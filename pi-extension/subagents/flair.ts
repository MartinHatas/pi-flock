import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { FlockEvent } from "./events.ts";

/**
 * QO-1 "Quack Ops": the UI's emoji and jokes, in one place. Display only: what the lead's model reads (message content,
 * details, prompts, guidelines) and the stored flock events never change; the panel, dashboard, feed, chips, cards and
 * notices add the flair when they draw. Off (`/fl emoji off`, Settings, the `flock-settings` entry, config
 * `flock.defaults.emoji`) draws the plain text as before QO-1. The 🦆 in the panel and dashboard title predates QO-1, so
 * it stays either way.
 *
 * Every emoji is one code point with Emoji_Presentation=Yes: no VS16, no ZWJ, no skin tone, no flag (test/flair.test.ts
 * checks this and every UI source file). pi-tui's visibleWidth counts each as 2 columns, and tmux 3.8 draws them 2 wide.
 */
export const EMOJI_MODES = ["on", "off"] as const;
export type EmojiMode = (typeof EMOJI_MODES)[number];

let on = true;
export const emojiOn = (): boolean => on;
export const setEmoji = (next: boolean) => { on = next; };
/** QO-2: the structure's emoji (state glyphs, switches, goal badge) apart from the flair: off inside plainGlyphs. */
let glyphs = true;
export const glyphsOn = (): boolean => on && glyphs;

/** The catalog: every emoji the UI adds. */
export const QUACK = {
  hatched: "🐣", incubating: "🥚", nest: "🪺", swept: "🧹", owl: "🦉", duck: "🦆", patching: "🩹", cap: "🧢",
  scrambled: "🍳", dns: "📡", coffee: "⌛", nap: "🛌", south: "🏁", feed: "🍞", home: "🏡", legend: "📜", goal: "🥅",
  settings: "🔧", children: "🐥", unread: "📬", inboxZero: "📭", quiet: "💤", grass: "🌱", trophy: "🏆", salute: "🫡",
  fish: "🐟", ghost: "👻", search: "🔍", feather: "🪶", packed: "📦",
} as const;

/** `render()` with emoji off, whatever the switch says. */
export function plainly<T>(render: () => T): T {
  if (!on) return render();
  on = false;
  try {
    return render();
  } finally {
    on = true;
  }
}

/**
 * Flair is the first thing to drop when space is short: `render()` as the switch says while `fits` takes its result,
 * else `render()` plain (and only then does the normal cut happen).
 */
export function fitted<T>(render: () => T, fits: (rich: T) => boolean): T {
  if (!on) return render();
  const rich = render();
  return fits(rich) ? rich : plainly(render);
}
/** fitted for a text that must fit `width` columns. */
export const fit = (width: number, render: () => string): string => fitted(render, (rich) => visibleWidth(rich) <= width);

/** A text drawn later at a width not known yet: both forms, or one string when they're the same. */
export type Flaired = string | { rich: string; plain: string };
export function both(render: () => string): Flaired {
  if (!on) return render();
  const rich = render();
  const plain = plainly(render);
  return rich === plain ? rich : { rich, plain };
}
/** The form of `text` to draw in `width` columns: the rich one when it fits. */
export const pick = (text: Flaired, width: number): string => (typeof text === "string" ? text : visibleWidth(text.rich) <= width ? text.rich : text.plain);

/** QO-2: `render()` with the plain glyphs, its flair as the switch says. */
export function plainGlyphs<T>(render: () => T): T {
  if (!glyphsOn()) return render();
  glyphs = false;
  try {
    return render();
  } finally {
    glyphs = true;
  }
}

/** QO-2: a glyph slot, 2 columns while on (a 1-column glyph gets a space after it), the glyph as it is while off. */
export const slot = (glyph: string): string => (glyphsOn() && visibleWidth(glyph) < 2 ? `${glyph} ` : glyph);

/** Every glyph, emoji or plain, the spinner, and the flair's stand-ins (`⌂`, `•`): what may differ between the two layouts. */
const GLYPH_CHARS = /[\p{Extended_Pictographic}\u2800-\u28FF?◆●✓Ⅱ✗○◇◈◌◉↻!–⌂•◎]/gu;
/** A layout read without its glyphs, spacing and box fill. */
const skeleton = (lines: string[]) => lines.map((line) => stripVTControlCharacters(line).replace(GLYPH_CHARS, "").replace(/[\s─]+/g, " ").trim()).join("\n");

/**
 * QO-2 (rv-24): emoji never change a layout. `render()` with the emoji glyphs and with the plain ones; the emoji lines only
 * when they read the same as the plain ones but for the glyphs (the same lines, rows, order, snippets and cuts), else the
 * plain ones. One comparison for a whole surface, on every render.
 */
export function sameLayout(render: () => string[]): string[] {
  if (!glyphsOn()) return render();
  const rich = render();
  const plain = plainGlyphs(render);
  return skeleton(rich) === skeleton(plain) ? rich : plain;
}

/** `on` text while emoji are on, else `off` (the plain text). */
export const flair = (onText: string, offText = ""): string => (on ? onText : offText);
/** `🐣 text` while on, `text` while off. */
export const prefixed = (emoji: string, text: string): string => (on ? `${emoji} ${text}` : text);

/** CH-1: a child's shell timeout event, as orders.ts records it: `api shell command timed out after 2h`. */
const SHELL_TIMEOUT = / shell command timed out after \d+[hms]$/;
/** CX-1: a child's compaction event: `api compacted 812k → ~120k`, `api compaction failed: model error`, `api compaction stuck`. */
const COMPACTED = /^\S+ compact(?:ed \d\S*(?: → ~\S+)?|ion failed: [a-z ]+|ion stuck)$/;
/** The glyph a flock event's line starts with while on (`⌛ ` for a child's shell timeout, `📦 ` for its compaction), else "". Drawn, never stored. */
export const eventGlyph = (event: Pick<FlockEvent, "kind" | "text">): string => {
  if (!on || event.kind !== "note") return "";
  return SHELL_TIMEOUT.test(event.text) ? `${QUACK.coffee} ` : COMPACTED.test(event.text) ? `${QUACK.packed} ` : "";
};

/** The joke lines, each used once (one joke per message at most); each keeps the plain text's words around its pun. */
export const QUIPS = {
  quietPond: `${QUACK.quiet} no children, the pond is quiet`,
  touchGrass: `Nothing needs you. Go touch grass ${QUACK.grass}`,
  noCrumbs: `${QUACK.feed} No events yet: no crumbs`,
  inboxZero: `${QUACK.inboxZero} inbox zero. Achievement unlocked.`,
  /** QO-2: the hint it ends is led by the ready-to-close glyph, 🏁 already. */
  flySouth: "ready to fly south",
  napping: `${QUACK.nap} napping by the pond`,
  allGreen: `${QUACK.trophy} all checks green, ship it (responsibly)`,
  reading: `${QUACK.owl} reading your diff…`,
  lgtm: `LGTM: looks good to mallard ${QUACK.duck}`,
  sayNo: `${QUACK.duck} rubber duck says no`,
  patching: `${QUACK.patching} patching`,
  cap: `${QUACK.cap} cap reached: no more ducks were harmed`,
  scrambled: `${QUACK.scrambled} scrambled`,
  dns: `${QUACK.dns} DNS said no`,
  coffee: `${QUACK.coffee} the model went for coffee`,
  exit0: `exit 0 ${QUACK.salute}`,
  so42: `${QUACK.fish} so long, and thanks for all the reports`,
  leftFlock: `${QUACK.feather} left the flock`,
  /** Refusals: the reason text follows intact. */
  teapot: "418 I'm a duck:",
} as const;

/** The dashboard tabs' emoji, in TABS order (flock-dashboard.ts). */
export const TAB_EMOJI = { children: QUACK.children, feed: QUACK.feed, worktrees: QUACK.nest, goal: QUACK.goal, settings: QUACK.settings, legend: QUACK.legend } as const;

/** A failure's quip: DNS, a timeout, else scrambled. */
function failureQuip(text: string): string {
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(text)) return QUIPS.dns;
  if (/timed? ?out|ETIMEDOUT/i.test(text)) return QUIPS.coffee;
  return QUIPS.scrambled;
}

/** Memo of the 42nd report of `events` (the session's log): one scan per log change, not per line. */
let fortySecond: { events: readonly FlockEvent[]; length: number; event?: FlockEvent } | undefined;
function the42ndReport(events: readonly FlockEvent[]): FlockEvent | undefined {
  if (fortySecond?.events !== events || fortySecond.length !== events.length) {
    fortySecond = { events, length: events.length, event: events.filter((event) => event.kind === "report").at(41) };
  }
  return fortySecond.event;
}

/** An order sent to a child whose latest report or review before it is a blocking review: the fix. */
function isFixOrder(event: FlockEvent, events: readonly FlockEvent[]): boolean {
  // shortcut: scans back from the order (lastIndexOf, then to the child's previous report or review); index orders per child if a feed of thousands shows it.
  const at = events.lastIndexOf(event);
  for (let i = at - 1; i >= 0; i--) {
    const before = events[i];
    if (before.child !== event.child || (before.kind !== "report" && before.kind !== "review")) continue;
    return before.kind === "review" && before.level === "warn";
  }
  return false;
}

/**
 * The quip a flock event's line ends in, ` · 🦉 reading your diff…`, or "" (off, or nothing to say). `events`: the
 * session's log the event is in, for the 42nd report and a fix order; without it those two are skipped.
 */
export function eventQuip(event: Pick<FlockEvent, "kind" | "level" | "text" | "detail" | "child">, events?: readonly FlockEvent[]): string {
  if (!on) return "";
  const quip = ((): string => {
    switch (event.kind) {
      case "report":
        if (events && the42ndReport(events) === event) return QUIPS.so42;
        if (event.level === "error") return failureQuip(`${event.text}\n${event.detail ?? ""}`);
        return event.detail?.includes("Review cap reached") ? QUIPS.cap : "";
      case "result": return QUIPS.exit0;
      case "error": return failureQuip(`${event.text}\n${event.detail ?? ""}`);
      case "review":
        if (/ started review /.test(event.text)) return QUIPS.reading;
        if (event.level === "error") return QUIPS.scrambled;
        if (event.level === "warn") return QUIPS.sayNo;
        return /\bOK\b/.test(event.text) ? QUIPS.lgtm : "";
      case "gate": return / started review /.test(event.text) ? QUIPS.reading : "";
      case "order": return events && isFixOrder(event as FlockEvent, events) ? QUIPS.patching : "";
      case "close": return QUIPS.leftFlock;
      default: return "";
    }
  })();
  return quip ? ` · ${quip}` : "";
}
