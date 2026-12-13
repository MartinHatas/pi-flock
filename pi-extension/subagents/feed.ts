import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";
import type { FlockEvent } from "./events.ts";
import { ACCENT, PALETTE, RESET } from "./palette.ts";
import { clock } from "./timeline.ts";
import { textMatch } from "./display.ts";
import { eventGlyph, eventQuip, fit, flair, prefixed, QUACK, QUIPS } from "./flair.ts";

/**
 * DX-2: the dashboard's Feed, every flock event of every child, oldest first and newest at the bottom, selected on
 * open. `c` cycles the child filter, `k` the kind filter; Enter on an event with a child and an id opens that child's
 * timeline at its entry, else it expands the event's full text inline. Only the last FEED_PAGE events are rendered;
 * moving above the first loads FEED_PAGE more. Self-contained: the dashboard hands it keys and a body to fill, so it can
 * become a tab (DX-7).
 */

export type FeedKind = "all" | "reports" | "questions" | "reviews" | "errors";
export const FEED_KINDS: FeedKind[] = ["all", "reports", "questions", "reviews", "errors"];
const MATCHES: Record<FeedKind, (event: FlockEvent) => boolean> = {
  all: () => true,
  reports: (event) => event.kind === "report" || event.kind === "result",
  questions: (event) => event.kind === "question" || event.kind === "answer",
  reviews: (event) => event.kind === "review" || event.kind === "gate",
  errors: (event) => event.level === "error" || event.kind === "error",
};
/** Events rendered at most; older ones load a page at a time as the selection moves above them. */
export const FEED_PAGE = 500;

export type FeedSource = {
  events: () => readonly FlockEvent[];
  /** Child names in the dashboard's order: the `c` filter's cycle (children with events only). */
  children: () => string[];
  seen: (child: string) => number | undefined;
  /** The log started then; the branch has flock messages from before it. */
  since?: number;
  /** The clock event times are shown against: today's as `HH:MM`, older ones `MM-DD HH:MM`. Date.now by default. */
  now?: () => number;
};
/** Enter on an event of a child with an id: open its timeline there. */
export type FeedJump = { child: string; re: string; kind: FlockEvent["kind"]; envelope?: string };

const DIM = PALETTE.ready.ansi;
const BOLD = "\x1b[1m";
const dim = (text: string) => `${DIM}${text}${RESET}`;
const LEVEL_COLOUR: Record<FlockEvent["level"], string> = { info: "", warn: PALETTE.question.ansi, error: PALETTE.failed.ansi };
const two = (n: number) => String(n).padStart(2, "0");
/** `2026-12-10 08:12`. */
const dateTime = (at: number) => {
  const date = new Date(at);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
};

/**
 * `08:12 api reported done on order 3`: bold while its child has it unseen, amber or red for a warning or an error.
 * QO-1: its quip (` · 🦉 reading your diff…`) is added here, never stored: the filters match the event's own text.
 */
export function eventLine(source: Pick<FeedSource, "seen" | "now"> & Partial<Pick<FeedSource, "events">>, event: FlockEvent, width = Infinity): string {
  const unseen = !!event.child && event.ts > (source.seen(event.child) ?? 0);
  const head = `${dim(clock(event.ts, source.now?.()))} ${unseen ? BOLD : ""}${LEVEL_COLOUR[event.level]}`;
  const text = stripVTControlCharacters(event.text);
  // Its glyph (CH-1 `⌛ `) is flair too: only while the line fits `width` with it.
  const glyph = eventGlyph(event);
  const line = `${head}${glyph && visibleWidth(head + glyph + text) <= width ? glyph : ""}${text}`;
  // Flair drops first: the quip only while the whole line fits `width` with it.
  const quip = eventQuip(event, source.events?.());
  return `${line}${quip && visibleWidth(line) + visibleWidth(quip) <= width ? quip : ""}${RESET}`;
}

export class FlockFeed {
  child: string | undefined;
  kind: FeedKind = "all";
  /** DX-10: the tab's `/` filter, set by the dashboard: events whose text or detail has it (case-insensitive). */
  query: string | undefined;
  /** The selected event; undefined: the newest, following new ones as they come. */
  private selected: FlockEvent | undefined;
  private limit = FEED_PAGE;
  private offset = Infinity;
  private page = 1;
  /** Where the selected event and its expanded text were in the last render, and the body's height. */
  private shown: { line: number; end: number; height: number } | undefined;
  /** Just expanded: show as much of its text as fits on the next render. */
  private reveal = false;
  private readonly expanded = new Set<FlockEvent>();
  private cache: { events: readonly FlockEvent[]; length: number; child?: string; kind: FeedKind; query?: string; list: FlockEvent[] } | undefined;

  /** The events that pass the filters, oldest first; filtered again only when the log or a filter changes. */
  list(source: FeedSource): FlockEvent[] {
    const events = source.events();
    const cache = this.cache;
    if (cache && cache.events === events && cache.length === events.length && cache.child === this.child && cache.kind === this.kind && cache.query === this.query) return cache.list;
    const list = events.filter((event) => this.matches(event));
    this.cache = { events, length: events.length, child: this.child, kind: this.kind, query: this.query, list };
    return list;
  }

  private matches(event: FlockEvent): boolean {
    return (!this.child || event.child === this.child) && MATCHES[this.kind](event) && textMatch(this.query, event.text, event.detail);
  }

  /** DX-11: the selected event. */
  current(source: FeedSource): FlockEvent | undefined {
    const list = this.list(source);
    return list[this.index(list)];
  }

  /** `Feed · api · reports`. */
  title(): string {
    return `${prefixed(QUACK.feed, "Feed")} · ${this.child ?? "all children"} · ${this.kind === "all" ? "all kinds" : this.kind}`;
  }

  hint(): string {
    return `↑↓ select · Enter open · c child: ${this.child ?? "all"} · k kind: ${this.kind} · PgUp/Dn Home/End · e/Esc back`;
  }

  /** Keys: undefined when not the feed's; `{ jump }` when Enter opens a timeline entry. */
  handleInput(source: FeedSource, data: string): { jump?: FeedJump } | undefined {
    const list = this.list(source);
    const at = this.index(list);
    const move = (to: number) => {
      // Above the rendered window: load the next page of older events.
      if (to < Math.max(0, list.length - this.limit)) this.limit += FEED_PAGE;
      const next = Math.max(0, Math.min(list.length - 1, to));
      this.selected = next === list.length - 1 ? undefined : list[next];
      // The first rendered event also shows what is above it (older ones to load, or the log's start).
      if (next !== at && next === Math.max(0, list.length - this.limit)) this.offset = 0;
      return {};
    };
    // rv-18: the selected event's expanded text scrolls first; past its end (or above its heading) the selection moves.
    const shown = this.shown;
    const below = shown ? shown.end - (this.offset + shown.height - 1) : 0;
    const above = shown ? this.offset - shown.line : 0;
    const scroll = (offset: number) => ((this.offset = offset), {});
    if (matchesKey(data, "up")) return above > 0 ? scroll(this.offset - 1) : move(at - 1);
    if (matchesKey(data, "down")) return below > 0 ? scroll(this.offset + 1) : move(at + 1);
    if (matchesKey(data, "pageUp")) return above > 0 ? scroll(this.offset - Math.min(above, this.page)) : move(at - this.page);
    if (matchesKey(data, "pageDown")) return below > 0 ? scroll(this.offset + Math.min(below, this.page)) : move(at + this.page);
    if (matchesKey(data, "home")) {
      move(Math.max(0, list.length - this.limit));
      return scroll(0);
    }
    if (matchesKey(data, "end")) {
      move(list.length - 1);
      return scroll(Infinity);
    }
    if (data === "c") {
      const names = this.children(source);
      this.child = names[(names.indexOf(this.child ?? "") + 1) % (names.length + 1)];
      return this.refilter();
    }
    if (data === "k") {
      this.kind = FEED_KINDS[(FEED_KINDS.indexOf(this.kind) + 1) % FEED_KINDS.length];
      return this.refilter();
    }
    if (matchesKey(data, "enter")) {
      const event = list[at];
      if (!event) return {};
      if (event.child && event.re) return { jump: { child: event.child, re: event.re, kind: event.kind, ...(event.envelope ? { envelope: event.envelope } : {}) } };
      if (event.detail) this.expanded.has(event) ? this.expanded.delete(event) : (this.expanded.add(event), (this.reveal = true));
      return {};
    }
  }

  /** DX-8: Home's Enter on an event with no timeline entry: the Feed selects it, without filters (`/` too) if they hide it, its text open. */
  show(event: FlockEvent) {
    if (!this.matches(event)) {
      this.child = undefined;
      this.kind = "all";
      this.query = undefined;
      this.refilter();
    }
    this.selected = event;
    if (event.detail) {
      this.expanded.add(event);
      this.reveal = true;
    }
  }

  /** The `c` cycle: children with events, in the dashboard's order, then any others in order of their first event. */
  private children(source: FeedSource): string[] {
    const named = new Set(source.events().flatMap((event) => (event.child ? [event.child] : [])));
    const ordered = source.children().filter((name) => named.has(name));
    return [...ordered, ...[...named].filter((name) => !ordered.includes(name))];
  }

  private refilter() {
    this.selected = undefined;
    this.limit = FEED_PAGE;
    this.offset = Infinity;
    return {};
  }

  private index(list: FlockEvent[]): number {
    const at = this.selected ? list.indexOf(this.selected) : -1;
    return at >= 0 ? at : list.length - 1;
  }

  /** The body: `height` lines at most, `width` wide; the selected event always in view. */
  render(source: FeedSource, width: number, height: number): string[] {
    this.page = Math.max(1, height - 1);
    const list = this.list(source);
    const at = this.index(list);
    const first = Math.max(0, list.length - this.limit);
    const lines: string[] = [];
    let selectedLine = 0;
    let selectedEnd = 0;
    if (first > 0) lines.push(dim(`↑ ${first} older event${first === 1 ? "" : "s"}: move up to load`));
    else if (source.since !== undefined) lines.push(dim(`(events before ${dateTime(source.since)} are in each child's timeline)`));
    if (!list.length) lines.push(dim(source.events().length ? "No events match the filters." : fit(width, () => flair(QUIPS.noCrumbs, "No events yet."))));
    for (let i = first; i < list.length; i++) {
      const event = list[i];
      const chosen = i === at;
      if (chosen) selectedLine = lines.length;
      lines.push(truncateToWidth(`${chosen ? `${ACCENT}${BOLD}›${RESET}` : " "} ${eventLine(source, event, width - 2)}`, width, "…"));
      if (this.expanded.has(event) && event.detail) {
        for (const row of event.detail.split(/\r?\n/).flatMap((line) => wrapTextWithAnsi(stripVTControlCharacters(line).replace(/\t/g, "  "), Math.max(4, width - 8)))) lines.push(`        ${dim(row)}`);
      }
      if (chosen) selectedEnd = lines.length - 1;
    }
    // Part of the selected event always in view: its heading no lower than the last row, the end of its text no higher
    // than the first; else moving as little as possible (the end on open). Just expanded: as much of its text as fits.
    let offset = Math.min(this.offset, Math.max(0, lines.length - height));
    if (this.reveal) offset = Math.min(selectedLine, Math.max(offset, selectedEnd - height + 1));
    this.reveal = false;
    this.offset = Math.max(0, selectedLine - height + 1, Math.min(offset, selectedEnd));
    this.shown = { line: selectedLine, end: selectedEnd, height };
    return lines.slice(this.offset, this.offset + height);
  }
}
