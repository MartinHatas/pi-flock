import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type KeyId, type OverlayHandle } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";
import { ACCENT, glyphOf, LEGEND_EMOJI_WIDTH, PALETTE, paintReviewMode, RESET, REPORTED_PALETTE, REVIEW_PALETTE, switchDot, type StatePhase } from "./palette.ts";
import { displayPath, hangingWrap, humanIds, oneLine, textMatch } from "./display.ts";
import { copyText } from "./clipboard.ts";
import { frameEdge } from "./frame.ts";
import { goalChecks, type Goal } from "./goal.ts";
// Cyclic with flock-command.ts: TOGGLE_SHORTCUTS and worktreeLine are used only at render time, never at module load.
import { TOGGLE_SHORTCUTS, worktreeLine } from "./flock-command.ts";
import { headerFields, timelineGit, timelineLines, type Timeline, type TimelineEntry } from "./timeline.ts";
import type { FlockEvent } from "./events.ts";
import { eventLine, FlockFeed, type FeedJump, type FeedSource } from "./feed.ts";
import { both, emojiOn, fit, flair, pick, plainly, prefixed, QUACK, QUIPS, slot, TAB_EMOJI, type Flaired } from "./flair.ts";
import { FlockSettings, SETTINGS_HINT, SETTINGS_ROWS, SETTINGS_SHORTCUTS, type SettingsChange, type SettingsRow, type SettingsView } from "./flock-settings.ts";
import { canPrune, keepReason, type FlockWorktree } from "./worktree.ts";

/**
 * `/flock` dashboard: a focused overlay with the child list on the left, the
 * selected child's details on the right, the goal on top and a key bar below.
 * It only picks an action; flock-command.ts runs it (and its sub-dialogs), then
 * reopens the dashboard where it was (DX-9, DashboardPlace). DT-1: the details end in the child's timeline (timeline.ts), built once per
 * selection or change, never per frame. DT-2: two focuses: the list (↑↓ select) and the details (↑↓ scroll); Enter/→
 * moves into the details, ←/Esc back; `f` focuses the child's pane from either. DX-7: tabs (Children · Feed · Worktrees ·
 * Goal · Settings · Legend); DX-8: the list's `⌂ Home` row shows the goal, what needs you, counts and the latest events.
 */

/** `inPane`: the child asks the user in a dialog in its own pane (U-8); answer there, not with `a`. */
export type DashboardQuestion = { id: string; re?: string; audience?: string; question?: string; inPane?: boolean };
export type DashboardChild = {
  name: string;
  /** Item 15: the Alt+N that focuses it (live children 1…9, panel order). */
  key?: number;
  /** Closed in this session: listed dimmed after the live children; `m` reopens it. */
  closed?: boolean;
  /** A closed child whose saved checkout is gone (pruned): it can't be reopened. */
  checkoutRemoved?: boolean;
  /** Painted state glyph (live spinner frame). */
  glyph: string;
  /** Painted badge and name, e.g. `◆5 api`. */
  identity: string;
  /** Painted state label, e.g. `active · bash 12s`. */
  status: string;
  cwd?: string;
  branch?: string;
  /** A worktree child's branch is merged (panel.ts refreshes it every 10 s); live, so not taken from the cached timeline. */
  merged?: boolean;
  intent?: string;
  agent?: string;
  /** Current order (the latest accepted one), and the queued ones: what `x` can cancel. */
  order?: string;
  /** Every accepted, unreported order, oldest first; earlier ones than `order` are listed but can't be cancelled. */
  accepted?: string[];
  queued: string[];
  /** First line of each open order (orders.json `text`); missing for orders sent before it was stored. */
  orderTexts?: Record<string, string>;
  snippet?: string;
  /** Scoped goal of the child's current order. */
  goal?: string;
  /** The child's latest `ac-recap` and its age (`12m ago`). */
  recap?: { text: string; age: string };
  /** Latest report: painted status chip and its prose. */
  report?: { re?: string; chip: string; text: string };
  /** Painted review chip in its swatch: `◆ review?`, `◉ reviewing rv-2`, `✗ BLOCK 1·P0`, `↻ fixing rv-2 · 1 P0` (review.ts reviewState). */
  reviewChip?: string;
  /** Its reviews, oldest first, one per round. */
  reviews?: DashboardReview[];
  questions: DashboardQuestion[];
  reminded: boolean;
  /** Set when the child needs the user: asking, reported, failed or stalled, or ready to close. */
  attention?: Attention;
  /** RX-1: it reported and the lead's run ended without a reply: `reported partial on order 3` and the report's gist. */
  waiting?: { head: string; gist?: string };
  /** RX-1: parked by the lead's info: `↳ parked by lead: "<its first line>"`. */
  parked?: string;
  /** RX-1: `n` applies: it waits for its next step, or nothing is known to have reached it since a lead reload. */
  askLead?: boolean;
  /** DX-3: it has events newer than the user last looked at it: `•` before its name. */
  unread?: boolean;
};
/**
 * One review of a child: `line` is painted (`rv-2 r2 @abc1234 ✗ BLOCK 1·P0 2·P1 · gpt-5 · 3m`); `running`: its reviewer's
 * name while its pane is live; `findings`: its P0/P1 headlines; `model`: the one it ran, when known.
 */
export type DashboardReview = { id: string; line: string; running?: string; findings: string[]; model?: string };
export type DashboardView = {
  /** Painted `🦆 ● flock`: the title's start, before the tabs. */
  name?: string;
  /** Painted title after the tabs: goal badge, state counts, `• N unread`. */
  title: string;
  /** DX-8: painted state counts for Home, `2 working · 1 asking`. */
  counts?: string;
  /** DX-7: the Legend tab's lines. */
  legend?: (width?: number) => string[];
  /** QO-1/QO-2: `name`, `title` and `counts` without emoji, for where the emoji don't fit. */
  plain?: { name?: string; title: string; counts?: string };
  goal?: Pick<Goal, "objective" | "criteria" | "leadMay" | "accepted" | "ticket"> & { status: string };
  recap?: string;
  /** `lead edits: api 3`: the lead's own counted repo changes (LD-3). */
  leadEdits?: string;
  /** A config.json problem the user must fix (`fix worktrees.branchPattern in config.json: …`). */
  configError?: string;
  flockOn: boolean;
  autoSpawn: boolean;
  autoClose?: boolean;
  /** Review gate mode in effect. */
  reviewMode?: string;
  /** Reviews per fix loop (Infinity: unlimited). */
  reviewRounds?: number;
  children: DashboardChild[];
  /** DT-1: a child's timeline from its records (timeline.ts childTimeline). */
  timeline?: (name: string) => Timeline | undefined;
  /** Changes whenever the lead session gains an entry (its leaf id): a timeline built before it may be stale. */
  stamp?: string;
  /** DX-2: the flock event log (events.ts flockEvents), oldest first; `eventsSince`: when it started, if the branch has older flock messages. */
  events?: () => readonly FlockEvent[];
  eventsSince?: number;
  /** DX-3: when the user last looked at a child, and marking it seen now. */
  seen?: (child: string) => number | undefined;
  markSeen?: (child: string) => void;
  /** HL-1: how many children have unread events (the title's `• N unread`), and `M`: mark them all seen, returning how many. */
  unread?: number;
  markAllSeen?: () => number;
  /** The clock the feed and timeline times are shown against (today's as `HH:MM`, older `MM-DD HH:MM`); Date.now by default. */
  now?: () => number;
};

/** `ask ×1`, `always ×∞`: the review switch, its round cap after a gate that is on. */
export const reviewSwitch = (mode: string | undefined, rounds: number | undefined) =>
  `${paintReviewMode(mode)}${mode && mode !== "off" && rounds ? ` ×${rounds === Infinity ? "∞" : rounds}` : ""}`;

/**
 * `decide`: `f` on a child whose done work waits for your review decision. The tabs' own picks: `prune` (Enter on a
 * worktree, `path`), `pruneAll` (`p`), and the Goal tab's keys (`goalToggle` with the check's index in `check`).
 */
export type DashboardAction = "focus" | "peek" | "message" | "answer" | "cancel" | "close" | "askLead" | "reviewNow" | "spawn" | "flock" | "autospawn" | "autoclose" | "review" | "decide"
  | "prune" | "pruneAll" | "goalCheck" | "goalToggle" | "goalSet" | "goalTicket" | "goalPause" | "goalComplete" | "goalClear";
/** The switches o/u/d/v flip in place; false when it must close first (delegate off asks). */
export type DashboardToggle = (toggle: "flock" | "autospawn" | "autoclose" | "review") => boolean;
export type DashboardPick = { action: DashboardAction; name?: string; path?: string; check?: number };

type Key = { key: KeyId; label: string; action: DashboardAction; text: string };
/** What the dashboard uses of pi-tui's TUI. */
type Tui = { requestRender(): void; terminal: { rows: number; write?(data: string): void } };
/** The Children tab's action keys; the tab jumps, `?` and Esc are in GLOBAL_KEYS. */
export const DASHBOARD_KEYS: Key[] = [
  { key: "f", label: "f", action: "focus", text: "focus the child's pane, from the list or the details; on a review? child, its review decision" },
  { key: "p", label: "p", action: "peek", text: "peek at the child's screen" },
  { key: "m", label: "m", action: "message", text: "send an order or info; reopens a closed child" },
  { key: "a", label: "a", action: "answer", text: "answer the child's question to the lead" },
  { key: "x", label: "x", action: "cancel", text: "cancel the current order (asks first)" },
  { key: "c", label: "c", action: "close", text: "close the child (asks first)" },
  { key: "n", label: "n", action: "askLead", text: "ask the lead for the next step of a child waiting for one (once per lead run)" },
  { key: "r", label: "r", action: "reviewNow", text: "review now: a reviewer checks the commit of the child's last report (else its checkout's HEAD), in any review mode" },
  { key: "s", label: "s", action: "spawn", text: "spawn an agent" },
  { key: "o", label: "o", action: "flock", text: "delegate on/off (flock mode): on, the lead hands work to children; off, a plain pi session" },
  { key: "u", label: "u", action: "autospawn", text: "autospawn on/off: new launches skip the approval preview" },
  { key: "d", label: "d", action: "autoclose", text: "autoclose on/off: a child closes once it reports done" },
  { key: "v", label: "v", action: "review", text: "review gate off → ask → auto → always: who decides whether a reviewer checks a child's done work with new commits (nobody, you, the lead, always); ×N on the switches line: reviews per fix loop, set with /flock review rounds <n|unlimited>" },
];
const ACTION_WORDS: Partial<Record<DashboardAction, string>> = {
  focus: "focus", peek: "peek", message: "message", answer: "answer", cancel: "cancel", close: "close", askLead: "ask lead", reviewNow: "review",
  spawn: "spawn", flock: "delegate", autospawn: "autospawn", autoclose: "autoclose", review: "review gate", decide: "decide",
};

/** DX-7: the tabs, in their Tab order. */
export const TABS = ["children", "feed", "worktrees", "goal", "settings", "legend"] as const;
export type DashboardTab = (typeof TABS)[number];
export const TAB_TITLES: Record<DashboardTab, string> = { children: "Children", feed: "Feed", worktrees: "Worktrees", goal: "Goal", settings: "Settings", legend: "Legend" };
/** Each tab's direct key, from any tab; on its own tab it goes back to Children. */
export const TAB_JUMPS: Record<string, DashboardTab> = { e: "feed", w: "worktrees", g: "goal", ",": "settings", l: "legend" };
/** DX-8: the Children list's top row; the details show Home while it is selected. */
export const HOME = "⌂";

/** A key as the `?` help and the key-collision check list it: `key` is a pi-tui KeyId or the typed character. */
export type TabKey = { key: string; label: string; text: string };
/** Keys every tab reads before its own; Alt+1…9 too (focus the child numbered N). */
export const GLOBAL_KEYS: TabKey[] = [
  { key: "tab", label: "Tab", text: "next tab: Children · Feed · Worktrees · Goal · Settings · Legend" },
  { key: "shift+tab", label: "⇧Tab", text: "previous tab" },
  { key: "e", label: "e", text: "Feed: every flock event, newest at the bottom (unseen in bold); c filters by child, k by kind, Enter opens the event's timeline entry or its full text" },
  { key: "w", label: "w", text: "Worktrees: the flock worktrees; Enter prunes a merged, clean one (asks first) or says why it stays, p prunes them all" },
  { key: "g", label: "g", text: "Goal: objective, status, ticket and checks; set, check, pause or complete it" },
  { key: ",", label: ",", text: "Settings: delegate, autospawn, autoclose, review, rounds, recap, transcript and emoji; ←→ change the review mode either way and the rounds" },
  { key: "l", label: "l", text: "Legend: what the colours mean" },
  { key: "M", label: "M", text: "mark all seen: every child's events count as seen, so • N unread, the ── new ── rules and the Feed's bold go" },
  { key: "?", label: "?", text: "this key help" },
  { key: "escape", label: "Esc", text: "close the dashboard from Children's list; from the details back to the list; from any other tab back to Children; a kept / filter clears first" },
];
const NAV = (text: string): TabKey[] => [
  { key: "up", label: "↑", text }, { key: "down", label: "↓", text }, { key: "k", label: "k", text }, { key: "j", label: "j", text },
];
const SCROLL: TabKey[] = [
  { key: "pageUp", label: "PgUp", text: "a page up" }, { key: "pageDown", label: "PgDn", text: "a page down" },
  { key: "home", label: "Home", text: "to the top" }, { key: "end", label: "End", text: "to the bottom" },
];
/** Each tab's own keys: what they do there (no key twice in a tab, none of them global; test/flock-command.test.ts checks). */
export const TAB_KEYS: Record<DashboardTab, TabKey[]> = {
  children: [
    ...NAV("in the list: select a child; in the details: scroll a line"),
    { key: "enter", label: "Enter", text: "into the details; on a review line, its entry in the timeline, or its reviewer's pane while it runs; in Home's details, open the selected event" },
    { key: "right", label: "→", text: "into the details" },
    { key: "left", label: "←", text: "from the details back to the list" },
    ...SCROLL, { key: "shift+up", label: "⇧↑", text: "scroll the details a line up" }, { key: "shift+down", label: "⇧↓", text: "scroll the details a line down" },
    ...DASHBOARD_KEYS.map(({ key, label, text }) => ({ key, label, text })),
    { key: "/", label: "/", text: "filter the children by name, intent, profile, branch, order goal or last report; Home stays, Alt+N numbers don't change" },
    { key: "y", label: "y", text: "copy: in the list the child's last report; in the details the timeline entry at the top of the view (Home: the selected event)" },
  ],
  feed: [
    ...NAV("select an event; its open text scrolls first").slice(0, 2), ...SCROLL,
    { key: "enter", label: "Enter", text: "open the event's timeline entry in Children, or its full text here" },
    { key: "c", label: "c", text: "filter by child: all → each child with events" },
    { key: "k", label: "k", text: "filter by kind: all, reports, questions, reviews, errors" },
    { key: "/", label: "/", text: "filter by the event's text and detail, with the child and kind filters" },
    { key: "y", label: "y", text: "copy the selected event's detail, else its text" },
  ],
  worktrees: [
    ...NAV("select a worktree"),
    { key: "enter", label: "Enter", text: "prune the selected worktree when it is merged, clean, flock's and idle (asks first); else say why it stays" },
    { key: "p", label: "p", text: "prune every merged, clean, idle flock worktree (asks first)" },
    { key: "/", label: "/", text: "filter by path and branch" },
    { key: "y", label: "y", text: "copy the selected worktree's path" },
  ],
  goal: [
    ...NAV("select a check, scrolled into view"), ...SCROLL,
    { key: "a", label: "a", text: "add an acceptance check" },
    { key: "space", label: "Space", text: "accept the selected check, or uncheck it" },
    { key: "s", label: "s", text: "set a new objective; its checks start over, so it asks first when there are some" },
    { key: "t", label: "t", text: "set the ticket key (ABC-1234), or none" },
    { key: "p", label: "p", text: "pause the goal, or resume it" },
    { key: "C", label: "C", text: "complete the goal (asks first)" },
    { key: "X", label: "X", text: "clear the goal (asks first)" },
    { key: "y", label: "y", text: "copy the objective and its checks as a markdown list" },
  ],
  settings: [
    ...NAV("choose a setting"),
    { key: "space", label: "Space", text: "change it: a switch flips, the review gate and rounds step forward" },
    { key: "right", label: "→", text: "change it forward" },
    { key: "left", label: "←", text: "change it back: the review gate and rounds step back" },
  ],
  legend: [...NAV("scroll a line"), ...SCROLL],
};
/**
 * DX-10: the tabs `/` filters: it opens a filter line in place of the key bar; typing filters live, Enter keeps the
 * filter (`/text` in the tab bar), Esc clears it. A kept filter is the tab's first Esc.
 */
export const FILTER_TABS: ReadonlySet<DashboardTab> = new Set(["children", "feed", "worktrees"]);
/** The Goal tab's picks, by key. */
const GOAL_PICKS: Record<string, DashboardAction> = { a: "goalCheck", " ": "goalToggle", s: "goalSet", t: "goalTicket", p: "goalPause", C: "goalComplete", X: "goalClear" };

/**
 * `approval`: the child's own launch approval dialog waits in its pane (P1-7). `decision`: its done work waits for your
 * review decision (`review?`). `block`: its latest review is BLOCK or has a P0/P1 and nothing was sent to it since.
 */
export type Attention = "question" | "approval" | "decision" | "block" | "reported" | "failed" | "done";

// A question only for the lead asks nothing of the user; a dialog in the child's pane blocks it like a question for the user.
export const ATTENTION_RANK: Record<Attention, number> = { question: 0, approval: 6, decision: 5, block: 4, reported: 3, failed: 2, done: 1 };

/** How urgently a child needs the user: question > approval > review? > BLOCK > reported > failed > done. 0 = nothing to do. */
export function urgency(child: { attention?: Attention; questions: DashboardQuestion[] }): number {
  if (child.attention === "question" && child.questions.some((q) => q.audience === "user")) return 7;
  return child.attention ? ATTENTION_RANK[child.attention] : 0;
}

/** Glyph and colour of an attention: the review ones from the review palette. */
export function attentionSwatch(attention: Attention): { glyph: string; emoji?: string; ansi: string } {
  return attention === "decision" || attention === "block" ? REVIEW_PALETTE[attention] : PALETTE[attention];
}

/** The child that most needs the user (first one on ties), if any. */
export function mostUrgent<T extends { attention?: Attention; questions: DashboardQuestion[] }>(children: T[]): T | undefined {
  let best: T | undefined;
  for (const child of children) if (urgency(child) > (best ? urgency(best) : 0)) best = child;
  return best;
}

/** The oldest open question for the user, else the oldest one. */
export function firstQuestion<T extends { audience?: string }>(questions: T[]): T | undefined {
  return questions.find((q) => q.audience === "user") ?? questions[0];
}

/** Questions `a` answers: those routed through the lead, not dialogs open in the child's pane. */
export function answerable<T extends { inPane?: boolean }>(questions: T[]): T[] {
  return questions.filter((q) => !q.inPane);
}

/** The key that is this child's next step, and the state colour it lights up in. */
export function recommendedKey(child: DashboardChild | undefined): { action: DashboardAction; phase: StatePhase } | undefined {
  // A question in the child's pane is answered there: f focuses it.
  if (child?.questions.length) return { action: firstQuestion(child.questions)?.inPane ? "focus" : "answer", phase: "question" };
  if (child?.attention === "approval") return { action: "focus", phase: "approval" };
  // Review: f opens the decision; BLOCK: m sends the findings back. Amber and red, as in the review palette.
  if (child?.attention === "decision") return { action: "focus", phase: "question" };
  if (child?.attention === "block") return { action: "message", phase: "failed" };
  if (child?.attention === "reported") return { action: "focus", phase: "reported" };
  // UX-3: first see what broke.
  if (child?.attention === "failed") return { action: "peek", phase: "failed" };
  if (child?.attention === "done") return { action: "close", phase: "done" };
}

/** What to do for each state; the dashboard's `?` help and the README table say the same. */
export const NEXT_STEPS: Array<{ phase: StatePhase; when: string; todo: string; swatch?: { glyph: string; emoji?: string } }> = [
  { phase: "question", when: `${PALETTE.question.word} you`, todo: "f → answer the dialog in its pane" },
  { phase: "question", when: `${PALETTE.question.word} the lead`, todo: "nothing: the lead answers; a answers it yourself" },
  { phase: "approval", when: PALETTE.approval.word, todo: "f → approve or cancel its launch in its pane" },
  { phase: "question", swatch: REVIEW_PALETTE.decision, when: REVIEW_PALETTE.decision.word, todo: "f → decide whether a reviewer checks it" },
  { phase: "failed", swatch: REVIEW_PALETTE.block, when: REVIEW_PALETTE.block.word, todo: "m → send the findings back (the lead usually does)" },
  { phase: "working", swatch: REVIEW_PALETTE.fixing, when: REVIEW_PALETTE.fixing.word, todo: "nothing: its findings went back; its next report decides" },
  { phase: "reported", swatch: REPORTED_PALETTE.waiting, when: "waiting for next step", todo: "the lead didn't reply: m sends an order, c closes it, f reads its pane, n asks the lead" },
  { phase: "working", swatch: REPORTED_PALETTE.reading, when: REPORTED_PALETTE.reading.word, todo: "nothing: the lead's run has its report" },
  { phase: "working", swatch: REPORTED_PALETTE.queued, when: REPORTED_PALETTE.queued.word, todo: "nothing: the lead's next message is on its way" },
  { phase: "ready", swatch: REPORTED_PALETTE.parked, when: REPORTED_PALETTE.parked.word, todo: "nothing: the lead answered with an info and waits on purpose; m sends an order, c closes it" },
  { phase: "done", when: PALETTE.done.word, todo: "c → close it" },
  { phase: "done", when: "done · not merged", todo: "merge its worktree branch, then c → close it" },
  { phase: "failed", when: `${PALETTE.failed.word}/stalled`, todo: "p → peek at what broke; f focuses its pane" },
  { phase: "working", when: PALETTE.working.word, todo: "nothing; p to peek, x to cancel the order" },
];

const DIM = PALETTE.ready.ansi;
const BOLD = "\x1b[1m";
const INVERSE = "\x1b[1;7m";
const dim = (text: string) => `${DIM}${text}${RESET}`;

/** Item 15: dim `1›` before a lead row, the Alt+N that focuses it; blank for rows past 9, nothing in a child's panel. */
export const focusKeyTag = (key: number | undefined, keyed = !process.env.PI_SUBAGENT_SESSION) =>
  key ? `${dim(`${key}›`)} ` : keyed ? "   " : "";

/** The orders `x` can cancel, the running one first so it is the default pick. */
export function cancelTargets(child: DashboardChild | undefined): string[] {
  return child ? [...(child.order ? [child.order] : []), ...child.queued] : [];
}

/** Every open order: the accepted ones (oldest first), then the queued ones. */
export function openOrderIds(child: Pick<DashboardChild, "order" | "accepted" | "queued">): string[] {
  return [...(child.accepted ?? (child.order ? [child.order] : [])), ...child.queued];
}

/** `7 · working · <first line>`: an open order for the details pane and the cancel picker. */
export function orderLine(child: Pick<DashboardChild, "order" | "queued" | "orderTexts">, id: string): string {
  const text = child.orderTexts?.[id];
  const state = id === child.order ? PALETTE.working.word : child.queued.includes(id) ? "queued" : "accepted";
  return [humanIds(id).replace(/^order /, ""), state, ...(text ? [oneLine(text)] : [])].join(" · ");
}

/** Whether a key does something for this view and selection; unlit keys are ignored. */
export function keyEnabled(action: Key["action"], view: DashboardView, child: DashboardChild | undefined): boolean {
  // A closed child has no pane: only `m` (reopen) applies to it.
  if (child?.closed && (action === "focus" || action === "peek" || action === "close")) return false;
  if (child?.checkoutRemoved && action === "message") return false;
  switch (action) {
    case "focus": case "peek": case "message": case "close": return !!child;
    case "answer": return !!child && answerable(child.questions).length > 0;
    case "cancel": return cancelTargets(child).length > 0;
    case "askLead": return !!child?.askLead && !child.closed;
    case "reviewNow": return !!child && !child.closed && !!child.cwd;
    case "spawn": case "autospawn": case "review": return view.flockOn;
    default: return true;
  }
}

/** Below this width the dashboard drops the child list for the details (DT-1). */
const NARROW_WIDTH = 70;

/** DX-3: a child's details in focus this long count as seen. */
export const SEEN_MS = 1000;

/** Home lists this many of the latest flock events. */
export const HOME_EVENTS = 5;

/** Lines wrapped to `width`; an empty line stays one. */
const wrapAll = (lines: string[], width: number) => lines.flatMap((line) => (line ? wrapTextWithAnsi(line, Math.max(1, width)) : [""]));

/** A list entry: Home (no child), a child, or one of the selected child's reviews nested under it. */
type ListItem = { child: DashboardChild | undefined; review?: DashboardReview };

/** DX-8: a child that needs the user: a question for you, an approval, review?, BLOCK, waiting for its next step, failed. Not ready to close. */
export const needsYou = (child: DashboardChild) => urgency(child) > ATTENTION_RANK.done;

/**
 * DX-9: where the dashboard is. flock-command.ts keeps one across the reopenings of a visit (after `m`, a dialog, …),
 * so it comes back on the same tab, row, focus and scroll; Esc-to-close drops it and the next `/fl` starts fresh.
 */
export type DashboardPlace = {
  tab: DashboardTab;
  /** The selected row: a child's name or HOME; undefined on a fresh open (DX-8: the most urgent child, else Home). */
  selected?: string;
  /** A review line of the selected child, picked with ↑↓ below it. */
  review?: string;
  /** The selected row's place among Home and the children when last drawn: where the selection goes when its child is gone. */
  row: number;
  /** DT-2: which side the Children keys drive: the list (↑↓ select) or the details (↑↓ scroll). */
  focus: "list" | "detail";
  help: boolean;
  /** Scroll positions: each child's details (by name), Home, `?` help, and each other tab's body (`tab:<tab>`, `?:<tab>`). */
  offsets: Map<string, number>;
  /** DX-3: each child's lastSeen when its details first showed in this visit: where its `── new ──` rule goes. */
  seenAt: Map<string, number | undefined>;
  feed?: FlockFeed;
  /** Home's selected event, counted back from the newest. */
  homeEvent: number;
  settingsRow: SettingsRow;
  worktreeRow: number;
  /** The Worktrees tab's list: read (git) when the tab opens and again after a prune. */
  worktrees?: FlockWorktree[];
  /** The Worktrees tab: why the worktree Enter was pressed on stays, or that `p` has nothing to prune. */
  note?: Flaired;
  goalRow: number;
  /** DX-10: each tab's `/` filter text, kept while the dashboard is open. */
  filters: Map<DashboardTab, string>;
};

export const dashboardPlace = (over: Partial<DashboardPlace> = {}): DashboardPlace => ({
  tab: "children", row: 0, focus: "list", help: false, offsets: new Map(), seenAt: new Map(), homeEvent: 0, settingsRow: SETTINGS_ROWS[0], worktreeRow: 0, goalRow: 0, filters: new Map(), ...over,
});

/** What the dashboard needs beyond its view: the in-place switches, the Settings tab's state and setter, the flock worktrees. */
export type DashboardDeps = {
  toggle?: DashboardToggle;
  settings?: { view: () => SettingsView; change: (change: SettingsChange) => boolean };
  worktrees?: () => FlockWorktree[];
  /** DX-11: `y`'s copy; returns the notice. Default: clipboard.ts copyText through the terminal. */
  copy?: (text: string | undefined) => string;
};

/** A one-column tab: its heading, body lines (or a renderer that fills `height` rows), the selected line kept in view, its keys and bottom hint. */
type TabBody = {
  heading: Flaired; lines?: string[]; fill?: (height: number) => string[]; cursor?: { start: number; end: number };
  /** False: the cursor only scrolls into view after it moved (the Goal tab). */
  follow?: boolean;
  /** A last body row that always shows (the Worktrees tab's keep reason). */
  footer?: string;
  keys: string[]; hint: string; hintRight?: string;
};

export class FlockDashboard {
  private readonly place: DashboardPlace;
  private detailPage = 1;
  /** A one-column tab's page height, as last rendered. */
  private tabPage = 1;
  /** What the details show (a child's name, HOME, `?` for the help), as last rendered: the key of its scroll position. */
  private detailKey = "";
  /** The last render was under NARROW_WIDTH: the list, its review rows included, is hidden. */
  private narrow = false;
  /** DT-1: Enter on a finished review line (or a feed event) scrolls the details to its timeline entry on the next render: the first of these anchors there is. */
  private jump: string[] | undefined;
  /** The selected child's timeline, built when its key (child, lead session leaf, open orders, report, reviews) changes. */
  private built: { key: string; timeline?: Timeline } | undefined;
  /** Its rendered lines, per width and finished git reads. */
  private rendered: { key: string; lines: string[]; anchors: Map<string, number>; entries: TimelineEntry[] } | undefined;
  /** The Settings tab's rows, on place.settingsRow. */
  private settings: FlockSettings | undefined;
  /** DX-3: the child whose details are in focus, and the timer that marks it seen after SEEN_MS. */
  private viewing: { name: string; timer: ReturnType<typeof setTimeout> } | undefined;
  /** pi-tui's Focusable flag: undefined until the TUI first focuses the overlay, false while something else has the keyboard. */
  private keyboard: boolean | undefined;
  /** The overlay's handle (showDashboard), to hand the keyboard on or take it back. */
  private handle: OverlayHandle | undefined;
  /** What had the keyboard when the dashboard opened (Pi's editor): the keyboard back on it means no dialog is left. */
  private readonly base: unknown;
  /** What took the keyboard while the dashboard stepped aside, oldest first (seen at each frame). */
  private takers: unknown[] = [];
  /** rv-20 #1: stepped aside, but no frame without the dashboard drawn yet; removes the key guard. */
  private handoff: (() => void) | undefined;
  /** A refused key's reason (onShown) or `y`'s copy notice; shown on the bottom edge until the next key. */
  private notice: Flaired | undefined;
  /** The Alt+N numbers as last drawn: Alt+N focuses that child, not whichever holds the number now. */
  private shownKeys = new Map<number, string>();
  /** The Goal tab's selection moved: scroll to it on the next frame; otherwise the body keeps its own scroll. */
  private follow = false;
  private closed = false;
  /** DX-10: the open `/` filter line: it has the keys until Enter or Esc. Inside the dashboard, so the dashboard keeps the keyboard. */
  private filter: Input | undefined;
  /** DX-11: the selected child's timeline entries as last drawn, in detail lines: `y` in the details copies the one at the top. */
  private entries: TimelineEntry[] = [];
  private readonly tui: Tui;
  private readonly view: () => DashboardView;
  private readonly done: (pick: DashboardPick | undefined) => void;
  private readonly deps: DashboardDeps;

  /** `place`: where to open (DX-9), or just the selected child's name. */
  constructor(
    tui: Tui,
    view: () => DashboardView,
    done: (pick: DashboardPick | undefined) => void,
    place: DashboardPlace | string = dashboardPlace(),
    deps: DashboardDeps = {},
  ) {
    this.tui = tui;
    this.view = view;
    // A child shown for less than SEEN_MS when the dashboard closes isn't seen.
    this.done = (pick) => {
      this.closed = true;
      this.endHandoff();
      this.watchSeen(undefined, undefined);
      done(pick);
    };
    this.base = (tui as { getFocusedComponent?(): unknown }).getFocusedComponent?.();
    this.place = typeof place === "string" ? dashboardPlace({ selected: place }) : place;
    this.deps = deps;
    // A commit range read in the background repaints the open dashboard.
    timelineGit.changed = () => tui.requestRender();
  }

  invalidate() {}

  /** showDashboard hands over the overlay's handle once Pi shows it. */
  attach(handle: OverlayHandle) {
    this.handle = handle;
  }

  get focused(): boolean {
    return this.keyboard !== false;
  }

  /**
   * wo-2: any dialog that takes the keyboard while the dashboard is open (a flock dialog, another extension's, Pi's)
   * mounts and is focused with `tui.setFocus`; pi-tui then sets this false. The dashboard steps aside: it draws nothing,
   * so the dialog it would cover is what the user sees and what Esc acts on. When the dialog closes, pi-tui's overlay
   * focus restore sets it true again and the dashboard is back as it was.
   *
   * rv-20: until the first frame without the dashboard is drawn the screen still shows it, so keys then are the user's
   * reaction to it: a TUI input listener drops them (#1). pi-tui also hands the keyboard back here when an overlay above
   * closes while an inline dialog that took it first is still mounted: the dashboard passes it on to that dialog (#3).
   */
  set focused(value: boolean) {
    if (value) {
      const pending = this.pendingTaker();
      // Deferred: pi-tui is still inside setFocus.
      if (pending && this.handle) return void queueMicrotask(() => this.handle?.unfocus({ target: pending as never }));
      this.takers = [];
      this.endHandoff();
    } else if (this.keyboard !== false) {
      this.handoff ??= (this.tui as { addInputListener?(listener: () => { consume: boolean }): () => void }).addInputListener?.(() => ({ consume: true }));
      this.watchSeen(undefined, undefined);
    }
    if (this.keyboard === value) return;
    this.keyboard = value;
    // DX-10: the filter line shows the hardware cursor only while the dashboard has the keyboard.
    if (this.filter) this.filter.focused = value;
    this.tui.requestRender();
  }

  /** The newest dialog that took the keyboard and is still mounted (an inline one; a closed overlay is gone). */
  private pendingTaker(): unknown {
    const root = this.tui as unknown;
    return [...this.takers].reverse().find((taker) => taker !== this.base && mounted(root, taker));
  }

  private endHandoff() {
    this.handoff?.();
    this.handoff = undefined;
  }

  /** A frame while stepped aside: the dialog is on screen now, so keys are for it; and with the keyboard back on what had it at open (no dialog left), take it back (#3). */
  private aside(): string[] {
    this.endHandoff();
    const focus = (this.tui as { getFocusedComponent?(): unknown }).getFocusedComponent?.();
    if (focus && focus !== this && !this.takers.includes(focus)) this.takers.push(focus);
    if (focus && focus === this.base && this.handle && mounted(this.tui, focus)) {
      queueMicrotask(() => {
        if (!this.closed && (this.tui as { getFocusedComponent?(): unknown }).getFocusedComponent?.() === this.base) this.handle?.focus();
      });
    }
    return [];
  }

  /** Pi can drop the overlay without `done` (reload, session switch): a pending seen timer and the key guard go with it. */
  dispose() {
    this.closed = true;
    this.endHandoff();
    this.watchSeen(undefined, undefined);
  }

  /**
   * The selected child; undefined: Home. On a fresh open the child that most needs the user, else Home (DX-8); when the
   * selected child has gone, the row now at its place (DX-9).
   */
  private current(view: DashboardView): DashboardChild | undefined {
    const { selected } = this.place;
    if (selected === HOME) return undefined;
    const children = this.listed(view);
    const found = children.find((child) => child.name === selected);
    if (found || selected === undefined) return found ?? mostUrgent(children.filter(needsYou));
    // DX-10: hidden by the filter: the first match.
    if (view.children.some((child) => child.name === selected)) return children[0];
    return [undefined, ...children][Math.min(this.place.row, children.length)];
  }

  /** DX-10: the children the list shows: those matching the Children filter. */
  private listed(view: DashboardView): DashboardChild[] {
    const query = this.place.filters.get("children");
    if (!query) return view.children;
    return view.children.filter((child) => textMatch(query, child.name, child.intent, child.agent, child.branch, child.goal, child.report?.text));
  }

  /** The selected review line of `child`, if one is picked, still there and shown (not in a collapsed list). */
  private currentReview(child: DashboardChild | undefined): DashboardReview | undefined {
    return this.narrow ? undefined : child?.reviews?.find((review) => review.id === this.place.review);
  }

  /** The list: Home, then every child, the selected one followed by its reviews; a collapsed list has no review rows to select. */
  private items(view: DashboardView, child: DashboardChild | undefined): ListItem[] {
    return [{ child: undefined }, ...this.listed(view).flatMap((item) => [{ child: item }, ...(item === child && !this.narrow ? (item.reviews ?? []).map((review) => ({ child: item, review })) : [])])];
  }

  handleInput(data: string) {
    const view = this.view();
    const place = this.place;
    // Item 15 (rv-17): the overlay has the keyboard, so Pi's Alt+N shortcuts never fire here; same focus as `f`'s pane.
    this.notice = undefined;
    if (this.filter) return this.filterInput(data);
    // DX-10: a kept filter is the tab's first Esc.
    if (matchesKey(data, "escape") && place.filters.delete(place.tab)) return this.tui.requestRender();
    const number = [1, 2, 3, 4, 5, 6, 7, 8, 9].find((n) => matchesKey(data, `alt+${n}` as KeyId));
    if (number) {
      // rv-20 #4: the child that had the number on screen.
      const name = this.shownKeys.size ? this.shownKeys.get(number) : view.children.find((item) => item.key === number)?.name;
      if (!name || !this.onShown(view, name, view.children.find((item) => item.name === name)?.name)) return;
      return this.done({ action: "focus", name });
    }
    if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
      const step = matchesKey(data, "shift+tab") ? -1 : 1;
      return this.switchTab(TABS[(TABS.indexOf(place.tab) + step + TABS.length) % TABS.length]);
    }
    if (place.tab !== "children" && matchesKey(data, "escape")) return this.switchTab("children");
    const jump = TAB_JUMPS[data];
    if (jump) return this.switchTab(jump === place.tab ? "children" : jump);
    if (data === "M") {
      const marked = view.markAllSeen?.() ?? 0;
      // The open timelines' `── new ──` rules read the seen marks again.
      place.seenAt.clear();
      const notice = marked ? `marked ${marked} ${marked === 1 ? "child" : "children"} seen` : "nothing unread";
      this.notice = marked ? both(() => flair(`${QUIPS.inboxZero} ${notice}`, notice)) : notice;
      return this.tui.requestRender();
    }
    if (data === "?") {
      place.help = !place.help;
      if (place.help) place.offsets.delete(this.helpKey());
      return this.tui.requestRender();
    }
    if (data === "/" && FILTER_TABS.has(place.tab)) return this.openFilter();
    if (data === "y" && place.tab !== "settings" && place.tab !== "legend") {
      if (place.tab === "children" && !this.onShown(view, place.selected, this.current(view)?.name ?? HOME)) return;
      this.notice = (this.deps.copy ?? ((text) => copyText(text, { write: (out) => this.tui.terminal.write?.(out) })))(this.copied(view));
      return this.tui.requestRender();
    }
    if (place.tab === "children") return this.childrenInput(view, data);
    if (place.help) return this.scrollInput(this.helpKey(), data);
    if (place.tab === "feed") return this.feedInput(view, data);
    if (place.tab === "worktrees") return this.worktreesInput(data);
    if (place.tab === "goal") return this.goalInput(view, data);
    if (place.tab === "legend") return this.scrollInput("tab:legend", data);
    this.settingsPanel()?.handleInput(data);
    this.keepSettingsRow();
  }

  /** DX-10: the filter line, on the tab's kept filter if it has one. */
  private openFilter() {
    const filter = new Input({ prompt: "/" });
    filter.setValue(this.place.filters.get(this.place.tab) ?? "");
    filter.focused = this.focused;
    const close = () => {
      this.filter = undefined;
      this.tui.requestRender();
    };
    filter.onSubmit = close;
    filter.onEscape = () => {
      this.place.filters.delete(this.place.tab);
      close();
    };
    this.filter = filter;
    this.place.help = false;
    this.tui.requestRender();
  }

  /** Every key goes to the filter line while it is open; the tab filters as it changes. */
  private filterInput(data: string) {
    const filter = this.filter!;
    filter.handleInput(data);
    // Still open: not Esc (which cleared it) or Enter (which keeps it).
    if (this.filter) {
      const text = filter.getValue();
      if (text) this.place.filters.set(this.place.tab, text);
      else this.place.filters.delete(this.place.tab);
    }
    this.tui.requestRender();
  }

  /** DX-11: what `y` copies on this tab, focus and selection; undefined: nothing. */
  private copied(view: DashboardView): string | undefined {
    const place = this.place;
    const text = (() => {
      switch (place.tab) {
        case "feed": {
          const event = this.feed().current(feedSource(view));
          return event?.detail || event?.text;
        }
        case "worktrees": return this.worktreeShown()[place.worktreeRow]?.path;
        case "goal": {
          const goal = view.goal;
          if (!goal) return;
          const checks = goal.criteria.map((criterion, i) => `- [${goal.accepted?.[i] ? "x" : " "}] ${criterion}`);
          return [goal.objective, ...(checks.length ? ["", ...checks] : [])].join("\n");
        }
      }
      const child = this.current(view);
      // rv-21 #4: a closed child's row has no report text: its timeline has it.
      if (place.focus === "list") return child?.report?.text || (child && latestReport(view.timeline?.(child.name)));
      if (place.help) return;
      if (!child) {
        const events = latestEvents(view);
        const event = events[events.length - 1 - Math.min(place.homeEvent, events.length - 1)];
        return event?.detail || event?.text;
      }
      // The entry the top line of the details is in; above the timeline, or on one without text (an order's title), the first one in view with text.
      const top = place.offsets.get(this.detailKey) ?? 0;
      const entry = this.entries.filter((item) => item.line <= top).at(-1);
      return entry?.text || this.entries.find((item) => item.text && item.line >= top && item.line < top + this.detailPage)?.text;
    })();
    return text && stripVTControlCharacters(text);
  }

  private helpKey(): string {
    return this.place.tab === "children" ? "?" : `?:${this.place.tab}`;
  }

  private switchTab(tab: DashboardTab) {
    const place = this.place;
    place.tab = tab;
    place.help = false;
    place.note = undefined;
    // Each visit to Worktrees reads them again.
    if (tab === "worktrees") place.worktrees = undefined;
    if (tab === "feed") place.feed ??= new FlockFeed();
    this.tui.requestRender();
  }

  /** The Feed, with the tab's `/` filter. */
  private feed(): FlockFeed {
    const feed = (this.place.feed ??= new FlockFeed());
    feed.query = this.place.filters.get("feed");
    return feed;
  }

  private childrenInput(view: DashboardView, data: string) {
    const place = this.place;
    const child = this.current(view);
    const detail = place.focus === "detail";
    if (detail && (matchesKey(data, "escape") || matchesKey(data, "left"))) {
      place.focus = "list";
      return this.tui.requestRender();
    }
    if (matchesKey(data, "escape")) return this.done(undefined);
    const up = matchesKey(data, "up") || data === "k";
    const down = matchesKey(data, "down") || data === "j";
    // DX-8: in Home's details ↑↓ pick one of the latest events; Enter opens it as the Feed's Enter does.
    if (!child && detail && !place.help && (up || down || matchesKey(data, "enter"))) {
      const events = latestEvents(view);
      if (matchesKey(data, "enter")) {
        const event = events[events.length - 1 - Math.min(place.homeEvent, events.length - 1)];
        return event ? this.openEvent(view, event) : undefined;
      }
      place.homeEvent = Math.max(0, Math.min(events.length - 1, place.homeEvent + (up ? 1 : -1)));
      return this.tui.requestRender();
    }
    const scroll = matchesKey(data, "pageUp") ? -this.detailPage : matchesKey(data, "pageDown") ? this.detailPage
      : matchesKey(data, "shift+up") || (detail && up) ? -1 : matchesKey(data, "shift+down") || (detail && down) ? 1
      : matchesKey(data, "home") ? -Infinity : matchesKey(data, "end") ? Infinity : 0;
    if (scroll) {
      place.offsets.set(this.detailKey, Math.max(0, (place.offsets.get(this.detailKey) ?? 0) + scroll));
      return this.tui.requestRender();
    }
    if (matchesKey(data, "enter") || (!detail && matchesKey(data, "right"))) {
      // A review line: its reviewer's pane while it runs, else its entry in the timeline.
      const review = this.currentReview(child);
      if (review?.running && matchesKey(data, "enter")) return this.onShown(view, place.selected, child?.name ?? HOME) ? this.done({ action: "focus", name: review.running }) : undefined;
      if (review) this.jump = [review.id];
      place.focus = "detail";
      return this.tui.requestRender();
    }
    if (up || down) {
      const items = this.items(view, child);
      const review = this.currentReview(child);
      const index = items.findIndex((item) => item.child === child && item.review === review);
      const next = items[Math.max(0, Math.min(items.length - 1, index + (up ? -1 : 1)))];
      place.selected = next?.child?.name ?? HOME;
      place.review = next?.review?.id;
      return this.tui.requestRender();
    }
    const key = DASHBOARD_KEYS.find((item) => matchesKey(data, item.key) || data === item.key);
    if (!key) return;
    if (CHILD_ACTIONS.has(key.action) && !this.onShown(view, place.selected, child?.name ?? HOME)) return;
    if (!keyEnabled(key.action, view, child)) return;
    // FS-1: the switches flip in place; delegate off that asks first closes the dashboard for its dialog.
    const toggle = key.action === "flock" || key.action === "autospawn" || key.action === "autoclose" || key.action === "review" ? key.action : undefined;
    if (toggle && this.deps.toggle?.(toggle)) return this.tui.requestRender();
    // A held decision: its dialog.
    if (key.action === "focus" && child?.attention === "decision") return this.done({ action: "decide", name: child.name });
    this.done({ action: key.action, ...(child ? { name: child.name } : {}) });
  }

  /**
   * rv-20 #4, rv-21 #1: a child key (and Alt+N) acts only on `shown`, the child drawn at the last render. When the key
   * would act on another (`now`: it is gone, filtered out or its row moved), say so; the next frame shows the new selection.
   */
  private onShown(view: DashboardView, shown: string | undefined, now: string | undefined): boolean {
    // Before the first frame nothing was drawn.
    if (shown === undefined || shown === now) return true;
    this.notice = view.children.some((item) => item.name === shown) ? `${shown} no longer matches the filter` : `${shown} is gone`;
    this.tui.requestRender();
    return false;
  }

  /** The Feed's keys; Enter on an event of a child with an id opens its timeline in Children. */
  private feedInput(view: DashboardView, data: string) {
    const jump = this.feed().handleInput(feedSource(view), data)?.jump;
    if (jump) this.jumpTo(view, jump);
    this.tui.requestRender();
  }

  /** DX-8: an event picked in Home: its timeline entry like the Feed's Enter, else the Feed with its full text. */
  private openEvent(view: DashboardView, event: FlockEvent) {
    if (event.child && event.re) this.jumpTo(view, { child: event.child, re: event.re, kind: event.kind, ...(event.envelope ? { envelope: event.envelope } : {}) });
    else {
      this.switchTab("feed");
      const feed = this.feed();
      feed.show(event);
      // The `/` filter hid it: show() dropped it.
      if (!feed.query) this.place.filters.delete("feed");
    }
    this.tui.requestRender();
  }

  /** Children, the event's child in the details, scrolled to its entry. */
  private jumpTo(view: DashboardView, jump: FeedJump) {
    const place = this.place;
    place.tab = "children";
    place.help = false;
    // rv-21 #2: a Children filter that hides the child would open the first match instead.
    if (!this.listed(view).some((child) => child.name === jump.child)) place.filters.delete("children");
    place.selected = jump.child;
    place.review = undefined;
    place.focus = "detail";
    // A report: its own entry, else its order's latest report, else the order.
    this.jump = jump.kind === "report" ? [...(jump.envelope ? [`report:${jump.envelope}`] : []), `report:${jump.re}`, jump.re] : [jump.re];
    // The rule stays where it was before this visit.
    if (!place.seenAt.has(jump.child)) place.seenAt.set(jump.child, view.seen?.(jump.child));
    view.markSeen?.(jump.child);
  }

  /** The worktrees on this tab, read once per visit. */
  private worktreeList(): FlockWorktree[] {
    return (this.place.worktrees ??= this.deps.worktrees?.() ?? []);
  }

  /** DX-10: the worktrees the tab shows: those whose path or branch has the filter. */
  private worktreeShown(): FlockWorktree[] {
    const query = this.place.filters.get("worktrees");
    return this.worktreeList().filter((worktree) => textMatch(query, worktree.path, worktree.branch));
  }

  private worktreesInput(data: string) {
    const place = this.place;
    const list = this.worktreeShown();
    const up = matchesKey(data, "up") || data === "k";
    if (up || matchesKey(data, "down") || data === "j") {
      place.worktreeRow = Math.max(0, Math.min(list.length - 1, place.worktreeRow + (up ? -1 : 1)));
      place.note = undefined;
      return this.tui.requestRender();
    }
    if (matchesKey(data, "enter")) {
      const worktree = list[Math.min(place.worktreeRow, list.length - 1)];
      if (!worktree) return;
      const kept = keepReason(worktree);
      if (!kept) return this.done({ action: "prune", path: worktree.path });
      place.note = `${worktree.branch} stays: ${kept}`;
      return this.tui.requestRender();
    }
    if (data === "p") {
      // p prunes them all, filtered out or not (flock-command.ts reads the whole list).
      const all = this.worktreeList();
      if (all.some(canPrune)) return this.done({ action: "pruneAll" });
      place.note = all.length ? "Nothing to prune: every worktree is unmerged, dirty, running or not flock's." : both(() => prefixed(QUACK.swept, "No flock worktrees to prune."));
      return this.tui.requestRender();
    }
  }

  private goalInput(view: DashboardView, data: string) {
    const place = this.place;
    const goal = view.goal;
    const up = matchesKey(data, "up") || data === "k";
    if (up || matchesKey(data, "down") || data === "j") {
      place.goalRow = Math.max(0, Math.min((goal?.criteria.length ?? 1) - 1, place.goalRow + (up ? -1 : 1)));
      this.follow = true;
      return this.tui.requestRender();
    }
    // rv-20 #2: a long objective scrolls on its own, whatever check is selected.
    if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown") || matchesKey(data, "home") || matchesKey(data, "end")) return this.scrollInput("tab:goal", data);
    const action = GOAL_PICKS[matchesKey(data, "space") ? " " : data];
    if (!action || !goalKeyEnabled(action, goal)) return;
    this.done({ action, ...(action === "goalToggle" ? { check: Math.min(place.goalRow, goal!.criteria.length - 1) } : {}) });
  }

  /** The Settings tab's rows; a change that asks first (delegate off) closes the dashboard for its dialog, as `o` does. */
  private settingsPanel(): FlockSettings | undefined {
    const settings = this.deps.settings;
    if (!settings) return;
    return (this.settings ??= new FlockSettings(this.tui, settings.view, settings.change, () => this.done({ action: "flock" }), this.place.settingsRow));
  }

  private keepSettingsRow() {
    if (this.settings) this.place.settingsRow = this.settings.row;
  }

  /** ↑↓ j k a line, PgUp/PgDn a page, Home/End: a one-column tab's body or its help. */
  private scrollInput(key: string, data: string) {
    const step = matchesKey(data, "up") || data === "k" ? -1 : matchesKey(data, "down") || data === "j" ? 1
      : matchesKey(data, "pageUp") ? -this.tabPage : matchesKey(data, "pageDown") ? this.tabPage
      : matchesKey(data, "home") ? -Infinity : matchesKey(data, "end") ? Infinity : 0;
    if (!step) return;
    this.place.offsets.set(key, Math.max(0, (this.place.offsets.get(key) ?? 0) + step));
    this.tui.requestRender();
  }

  /** DX-3: `name`'s details are in focus: seen after SEEN_MS, unless the focus moves first. */
  private watchSeen(view: DashboardView | undefined, name: string | undefined) {
    if (name === this.viewing?.name) return;
    if (this.viewing) clearTimeout(this.viewing.timer);
    this.viewing = undefined;
    if (!name || !view?.markSeen) return;
    const markSeen = view.markSeen;
    const timer = setTimeout(() => {
      markSeen(name);
      this.tui.requestRender();
    }, SEEN_MS);
    timer.unref?.();
    this.viewing = { name, timer };
  }

  /**
   * `╭ 🦆 ● flock · [Children] Feed Worktrees Goal Settings Legend · 1 active ─ switches ╮`; only `[Children]` when the
   * tabs don't fit beside the switches, and no switches when even that doesn't.
   */
  private top(view: DashboardView, width: number): string {
    const inner = width - 2;
    const tabs = tabBar(this.place);
    const switches = switchesLine(view);
    const title = (bar: string, text: string, name = view.name) => [name, bar, text].filter(Boolean).join(" · ");
    // QO-1/QO-2: emoji first to go: the name, every tab, the title and the switches with them while the whole of it fits, else all of it plain.
    if (emojiOn() && visibleWidth(title(tabs, view.title)) + 2 <= inner - visibleWidth(switches) - 2) return frameEdge(title(tabs, view.title), switches, width, "╭╮");
    return plainly(() => {
      const name = view.plain?.name ?? view.name;
      const fits = (bar: string, right: string) => visibleWidth(title(bar, "", name)) + 2 <= inner - (right ? visibleWidth(right) + 2 : 0);
      const [full, short, right] = [tabBar(this.place), tabBar(this.place, true), switchesLine(view)];
      const [bar, edge] = fits(full, right) ? [full, right] : fits(short, right) ? [short, right] : [short, ""];
      return frameEdge(title(bar, view.plain?.title ?? view.title, name), edge, width, "╭╮");
    });
  }

  render(width: number): string[] {
    // Stepped aside: an overlay takes no layout space, so drawing nothing leaves the screen under it as it is.
    if (this.keyboard === false) return this.aside();
    if (width < 4) return [];
    // Set first: the key bar and the list read it.
    this.narrow = width < NARROW_WIDTH;
    const view = this.view();
    // QO-2: emoji glyphs only while every line with a glyph column fits with them; else the whole dashboard plain, decided on every render.
    if (emojiOn() && !this.glyphsFit(view, width)) return plainly(() => this.draw(this.view(), width));
    return this.draw(view, width);
  }

  /** The list's width in a dashboard `width` wide: 12–32 columns, always leaving the details at least 2; none when narrow. */
  private listWidth(width: number): number {
    const inner = width - 2;
    return this.narrow ? 0 : Math.max(0, Math.min(Math.max(12, Math.min(32, Math.floor(inner * 0.3))), inner - 3));
  }

  /**
   * The Children tab's lines led by a glyph fit on one line each, uncut and unwrapped: the list's child rows, and in the
   * details Home's Needs you rows or the child's head line (the help decides for itself, helpLines).
   */
  private glyphsFit(view: DashboardView, width: number): boolean {
    if (this.place.tab !== "children") return true;
    const child = this.current(view);
    const review = this.currentReview(child);
    const list = this.listWidth(width);
    const detail = Math.max(1, (this.narrow ? width - 2 : width - 3 - list) - 1);
    const rows = this.narrow ? [] : this.items(view, child).filter((item) => item.child && !item.review).map((item) => this.listLabel(view, item, child, review));
    const details = this.place.help ? [] : child ? [child.closed ? closedHead(child) : childHead(child)] : view.children.filter(needsYou).map(needsLine);
    return rows.every((line) => visibleWidth(line) <= list) && details.every((line) => visibleWidth(line) <= detail);
  }

  private draw(view: DashboardView, width: number): string[] {
    const place = this.place;
    if (place.tab !== "children") {
      // No numbers on screen here: Alt+N goes by the live ones.
      this.shownKeys.clear();
      this.watchSeen(view, undefined);
      return this.renderTab(view, width);
    }
    const child = this.current(view);
    place.selected = child?.name ?? HOME;
    place.row = child ? this.listed(view).indexOf(child) + 1 : 0;
    this.shownKeys = new Map(view.children.flatMap((item) => (item.key ? [[item.key, item.name] as [number, string]] : [])));
    this.watchSeen(view, place.focus === "detail" && !place.help ? child?.name : undefined);
    const inner = width - 2;
    const height = Math.max(12, Math.floor(this.tui.terminal.rows * 0.8));
    const row = (text: string) => `${ACCENT}│${RESET}${truncateToWidth(text, inner, "…", true)}${ACCENT}│${RESET}`;
    // DT-2: the focused side's edges and title in the accent, the other's dimmed.
    const listOn = place.focus === "list";
    const side = (span: number, label: string, on: boolean) => {
      const colour = on ? ACCENT : DIM;
      return truncateToWidth(`${colour}${label ? `─ ${on ? BOLD : ""}${label}${RESET}${colour} ` : ""}${"─".repeat(Math.max(0, span))}${RESET}`, Math.max(0, span), "");
    };
    const edge = (on: boolean) => `${on ? ACCENT : DIM}│${RESET}`;

    const top = this.top(view, width);
    const head = this.goalLines(view, inner).map(row);
    const keys = (this.filter ? this.filter.render(inner - 1) : packKeys(this.keyBar(view, child), inner - 1)).map((line) => row(` ${line}`));
    // DT-1: under 70 columns the list collapses (↑↓ still select) so the timeline keeps the width.
    const narrow = this.narrow;
    const leftWidth = this.listWidth(width);
    const rightWidth = narrow ? inner : inner - leftWidth - 1;
    const bodyHeight = Math.max(3, height - 2 - head.length - 2 - keys.length);
    const left = this.listLines(view, child, leftWidth, bodyHeight);
    const detailWidth = Math.max(1, rightWidth - 1);
    const { lines: details, anchors, entries = [] } = place.help ? { lines: wrapAll(helpLines("children", detailWidth), detailWidth), anchors: new Map<string, number>() }
      : child ? this.details(view, child, detailWidth) : { lines: wrapAll(this.homeLines(view, detailWidth), detailWidth), anchors: new Map<string, number>() };
    this.entries = entries;
    this.detailKey = place.help ? "?" : child?.name ?? HOME;
    const jumped = this.jump && !place.help ? this.jump.map((key) => anchors.get(key)).find((line) => line !== undefined) : undefined;
    this.jump = undefined;
    this.detailPage = bodyHeight;
    const offset = Math.max(0, Math.min(jumped ?? place.offsets.get(this.detailKey) ?? 0, details.length - bodyHeight));
    place.offsets.set(this.detailKey, offset);
    const right = details.slice(offset, offset + bodyHeight);
    const body = Array.from({ length: bodyHeight }, (_, i) => narrow
      ? `${ACCENT}│${RESET}${truncateToWidth(` ${right[i] ?? ""}`, rightWidth, "…", true)}${ACCENT}│${RESET}`
      : `${edge(listOn)}${truncateToWidth(left[i] ?? "", leftWidth, "…", true)}${ACCENT}│${RESET}${truncateToWidth(` ${right[i] ?? ""}`, rightWidth, "…", true)}${edge(!listOn)}`);
    const scrolls = details.length > bodyHeight;
    const lines = `${offset + 1}–${offset + right.length}${narrow ? "/" : " of "}${details.length}`;
    const enter = this.currentReview(child)?.running ? "Enter reviewer pane" : "Enter details";
    const listed = this.listed(view);
    // Narrow: shorter, the position first; Esc stays on the key bar.
    const hint = this.filter ? FILTER_HINT : narrow
      ? listOn
        ? `↑↓ ${child ? `${listed.indexOf(child) + 1}/${listed.length}` : "Home"} · ${scrolls ? `${lines} · ` : ""}${enter} · f focus pane`
        : `${scrolls ? `${lines} · ` : ""}↑↓ PgUp/Dn Home/End · ← back · f focus pane`
      : listOn
        ? `↑↓ select · ${enter} · f focus pane · ${scrolls ? `PgUp/Dn ⇧↑↓ Home/End scroll ${lines} · ` : ""}Tab tabs · Esc close`
        : `${child ? "↑↓ scroll" : "↑↓ event · Enter open"} · PgUp/Dn page · Home/End · ← back · f focus pane${scrolls ? ` · ${lines}` : ""}`;
    const bottom = frameEdge(this.notice ? `${PALETTE.question.ansi}${pick(this.notice, width - 4)}${RESET}` : dim(hint), "", width, "╰╯");
    const labelSpan = Math.min(inner, "Children".length + 4);

    return [
      top,
      ...head,
      narrow
        ? `${ACCENT}├${RESET}${side(labelSpan, "Children", listOn)}${side(inner - labelSpan, "Details", !listOn)}${ACCENT}┤${RESET}`
        : `${ACCENT}├${RESET}${side(leftWidth, "Children", listOn)}${ACCENT}┬${RESET}${side(rightWidth, "Details", !listOn)}${ACCENT}┤${RESET}`,
      ...body,
      narrow
        ? `${ACCENT}├${"─".repeat(inner)}┤${RESET}`
        : `${ACCENT}├${RESET}${side(leftWidth, "", listOn)}${ACCENT}┴${RESET}${side(rightWidth, "", !listOn)}${ACCENT}┤${RESET}`,
      ...keys,
      bottom,
    ].map((line) => truncateToWidth(line, width));
  }

  /** DX-7: a one-column tab: the frame, goal (but on Goal) and switches as always, the tab's heading, body, keys and hint. */
  private renderTab(view: DashboardView, width: number): string[] {
    const tab = this.place.tab;
    const inner = width - 2;
    const height = Math.max(12, Math.floor(this.tui.terminal.rows * 0.8));
    const row = (text: string) => `${ACCENT}│${RESET}${truncateToWidth(text, inner, "…", true)}${ACCENT}│${RESET}`;
    const head = tab === "goal" ? [] : this.goalLines(view, inner).map(row);
    const spec = this.place.help ? this.helpTab(inner - 1) : this.tabBody(view, inner - 1);
    const keys = (this.filter ? this.filter.render(inner - 1) : packKeys([...spec.keys, keyItem("Tab", "next tab"), keyItem("?", "keys"), keyItem("Esc", "back")], inner - 1)).map((line) => row(` ${line}`));
    const bodyHeight = Math.max(3, height - 2 - head.length - 2 - keys.length);
    const key = this.place.help ? this.helpKey() : `tab:${tab}`;
    const listHeight = spec.footer ? Math.max(1, bodyHeight - 1) : bodyHeight;
    const lines = spec.fill ? spec.fill(bodyHeight) : spec.lines ?? [];
    const scrolled = spec.fill ? lines : this.scrolled(key, lines, listHeight, spec.follow === false ? undefined : spec.cursor);
    this.follow = false;
    const body = spec.footer ? [...scrolled, ...Array(Math.max(0, listHeight - scrolled.length)).fill(""), spec.footer] : scrolled;
    const offset = this.place.offsets.get(key) ?? 0;
    const position = !spec.fill && lines.length > listHeight ? ` · ${offset + 1}–${offset + scrolled.length} of ${lines.length}` : "";
    const heading = truncateToWidth(pick(spec.heading, inner - 3), Math.max(0, inner - 3), "…");
    return [
      this.top(view, width),
      ...head,
      `${ACCENT}├─ ${BOLD}${heading}${RESET}${ACCENT} ${"─".repeat(Math.max(0, inner - 3 - visibleWidth(heading)))}┤${RESET}`,
      ...Array.from({ length: bodyHeight }, (_, i) => row(` ${body[i] ?? ""}`)),
      `${ACCENT}├${"─".repeat(inner)}┤${RESET}`,
      ...keys,
      frameEdge(this.notice ? `${PALETTE.question.ansi}${pick(this.notice, width - 4 - (spec.hintRight && !this.filter ? visibleWidth(spec.hintRight) + 2 : 0))}${RESET}` : dim(this.filter ? FILTER_HINT : `${spec.hint}${position}`), spec.hintRight && !this.filter ? dim(spec.hintRight) : "", width, "╰╯"),
    ].map((line) => truncateToWidth(line, width));
  }

  /** `height` lines of `lines` from the saved scroll position, moved as little as needs be to show `cursor`. */
  private scrolled(key: string, lines: string[], height: number, cursor?: { start: number; end: number }): string[] {
    let offset = this.place.offsets.get(key) ?? 0;
    if (cursor) offset = Math.min(cursor.start, Math.max(offset, cursor.end - height + 1));
    offset = Math.max(0, Math.min(offset, lines.length - height));
    this.place.offsets.set(key, offset);
    this.tabPage = height;
    return lines.slice(offset, offset + height);
  }

  private helpTab(width: number): TabBody {
    return { heading: `${TAB_TITLES[this.place.tab]} · keys`, lines: wrapAll(helpLines(this.place.tab, width), width), keys: [], hint: "↑↓ PgUp/Dn Home/End scroll · ? back" };
  }

  private tabBody(view: DashboardView, width: number): TabBody {
    switch (this.place.tab) {
      case "feed": {
        const feed = this.feed();
        const source = feedSource(view);
        return {
          heading: both(() => feed.title()), fill: (height) => feed.render(source, width, height), hint: feed.hint(),
          keys: [keyItem("c", `child: ${feed.child ?? "all"}`), keyItem("k", `kind: ${feed.kind}`), keyItem("Enter", "open"), keyItem("/", "filter"), keyItem("y", "copy")],
        };
      }
      case "worktrees": return this.worktreesTab(width);
      case "goal": return this.goalTab(view, width);
      case "settings": {
        const panel = this.settingsPanel();
        const row = panel ? SETTINGS_ROWS.indexOf(panel.row) : -1;
        return { heading: both(() => flair(`${TAB_EMOJI.settings} Settings`, "⚙ Settings")), lines: panel?.lines(width) ?? [dim("Settings are unavailable here.")], ...(row >= 0 ? { cursor: { start: row, end: row } } : {}), keys: [keyItem("↑↓", "choose"), keyItem("Space/←→", "change")], hint: SETTINGS_HINT, hintRight: SETTINGS_SHORTCUTS };
      }
      default: return { heading: both(() => prefixed(TAB_EMOJI.legend, "Legend · what the colours mean")), lines: wrapAll(view.legend?.(width) ?? [], width), keys: [keyItem("↑↓", "scroll")], hint: "↑↓ PgUp/Dn Home/End scroll · Esc back" };
    }
  }

  private worktreesTab(width: number): TabBody {
    const place = this.place;
    const all = this.worktreeList();
    const list = this.worktreeShown();
    place.worktreeRow = Math.max(0, Math.min(place.worktreeRow, list.length - 1));
    const prunable = all.filter(canPrune).length;
    const lines = list.length
      ? list.map((worktree, i) => truncateToWidth(`${i === place.worktreeRow ? `${ACCENT}${BOLD}›${RESET}` : " "} ${worktreeLine(worktree)}`, width, "…"))
      : [dim(all.length ? "No worktree matches the filter." : fit(width, () => flair(`${QUACK.nest} No nests: no flock worktrees in the repos this session's children used.`, "No flock worktrees in the repos this session's children used.")))];
    const selected = list[place.worktreeRow];
    return {
      heading: both(() => `${prefixed(TAB_EMOJI.worktrees, "Worktrees")} · ${list.length === all.length ? all.length : `${list.length} of ${all.length}`} · ${prunable} to prune`),
      lines,
      ...(place.note ? { footer: `${PALETTE.question.ansi}${pick(place.note, width)}${RESET}` } : {}),
      cursor: list.length ? { start: place.worktreeRow, end: place.worktreeRow } : undefined,
      keys: [keyItem("Enter", selected && canPrune(selected) ? "prune" : "why kept", !!selected), keyItem("p", "prune all merged", prunable > 0), keyItem("/", "filter"), keyItem("y", "copy path", !!selected)],
      hint: "↑↓ select · Enter prune or why it stays · p prune all merged · Esc back",
    };
  }

  private goalTab(view: DashboardView, width: number): TabBody {
    const place = this.place;
    const goal = view.goal;
    const enabled = (action: DashboardAction) => goalKeyEnabled(action, goal);
    const keys = [
      keyItem("a", "add check", enabled("goalCheck")), keyItem("Space", "accept/uncheck", enabled("goalToggle")), keyItem("s", goal ? "new objective" : "set goal"),
      keyItem("t", "ticket", enabled("goalTicket")), keyItem("p", goal?.status === "paused" ? "resume" : "pause", enabled("goalPause")),
      keyItem("C", "complete", enabled("goalComplete")), keyItem("X", "clear", enabled("goalClear")), keyItem("y", "copy", !!goal),
    ];
    if (!goal) return { heading: both(() => prefixed(TAB_EMOJI.goal, "Goal")), lines: [dim("No goal yet · s to set one")], keys, hint: "s set a goal · Esc back" };
    place.goalRow = Math.max(0, Math.min(place.goalRow, goal.criteria.length - 1));
    const lines = [
      ...hangingWrap("◎ ", oneLine(goal.objective), width),
      "",
      field("status", goal.status),
      field("ticket", goal.ticket ?? dim("none · t to set one")),
      ...(goal.leadMay?.length ? [field("lead may", oneLine(goal.leadMay.join(", ")))] : []),
      "",
      `${BOLD}Checks${RESET} ${dim(`· ${goalChecks(goal)}`)}`,
    ];
    if (!goal.criteria.length) lines.push(dim(" No checks yet · a to add one"));
    let cursor: { start: number; end: number } | undefined;
    goal.criteria.forEach((criterion, i) => {
      const mark = i === place.goalRow ? `${ACCENT}${BOLD}›${RESET}` : " ";
      const rows = hangingWrap(`${mark} ${goal.accepted?.[i] ? `${PALETTE.done.ansi}✓${RESET}` : "•"} ${i + 1}. `, criterion, width);
      if (i === place.goalRow) cursor = { start: lines.length, end: lines.length + rows.length - 1 };
      lines.push(...rows);
    });
    return { heading: both(() => `${prefixed(TAB_EMOJI.goal, "Goal")} · ${goalChecks(goal)}${allAccepted(goal) ? flair(` · ${QUIPS.allGreen}`) : ""}`), lines, cursor, follow: this.follow, keys, hint: "↑↓ select a check · PgUp/Dn Home/End scroll · Space accept/uncheck · Esc back" };
  }

  /** DX-8: Home: the goal, what needs you, the counts, the latest events and the switches. */
  /** QO-1: a line with flair is drawn plain when it doesn't fit `width`. */
  private homeLines(view: DashboardView, width: number): string[] {
    const goal = view.goal;
    const needs = view.children.filter(needsYou).sort((a, b) => urgency(b) - urgency(a));
    const events = latestEvents(view);
    const at = events.length - 1 - Math.min(this.place.homeEvent, events.length - 1);
    const picking = this.place.focus === "detail";
    const closed = view.children.filter((child) => child.closed).length;
    return [
      `${BOLD}${fit(width, () => flair(`${QUACK.home} Home`, `${HOME} Home`))}${RESET}`,
      "",
      fit(width, () => field("goal", goal ? `◎ ${oneLine(goal.objective)} ${dim(`· ${goal.status} · ${goalChecks(goal)}`)}${allAccepted(goal) ? flair(` ${QUACK.trophy}`) : ""}` : dim("none · g → s to set one"))),
      ...(goal ? [field("ticket", goal.ticket ?? dim("none"))] : []),
      "",
      `${BOLD}Needs you${RESET}`,
      ...(needs.length ? needs.map(needsLine) : [dim(fit(width, () => ` ${flair(QUIPS.touchGrass, "Nothing needs you")}`))]),
      "",
      pick(both(() => field("children", `${(emojiOn() ? view.counts : view.plain?.counts ?? view.counts) ?? `${view.children.length - closed} open`}${closed ? dim(` · ${closed} closed`) : ""}`)), width),
      ...(view.unread ? [fit(width, () => field("unread", `${BOLD}${flair(QUACK.unread, "•")} ${view.unread} unread${RESET} ${dim("· M mark all seen")}`))] : []),
      "",
      `${BOLD}Latest events${RESET} ${dim("· e opens the Feed")}`,
      ...(events.length ? events.map((event, i) => `${picking && i === at ? `${ACCENT}${BOLD}›${RESET}` : " "} ${eventLine(feedSource(view), event, width - 2)}`) : [dim(fit(width, () => ` ${flair(QUIPS.noCrumbs, "No events yet.")}`))]),
      "",
      fit(width, () => field("switches", switchesLine(view))),
      ...(view.children.length ? [] : ["", view.flockOn ? `Spawn agent ${ACCENT}${BOLD}(s)${RESET}` : dim("Flock mode is off · o to turn it on")]),
    ];
  }

  /** The selected child's details: its header and live state, then its timeline (cached; anchors shifted under the header). */
  private details(view: DashboardView, child: DashboardChild, width: number): { lines: string[]; anchors: Map<string, number>; entries?: TimelineEntry[] } {
    const key = [child.name, child.closed ? "closed" : "", view.stamp ?? "", openOrderIds(child).join(","), child.report?.chip ?? "",
      // A legacy review's model is read in the background (RN-1): the timeline is rebuilt once it is in.
      (child.reviews ?? []).map((review) => `${review.id}:${review.running ?? ""}:${review.model ?? ""}`).join(",")].join("|");
    if (this.built?.key !== key) this.built = { key, timeline: view.timeline?.(child.name) };
    const timeline = this.built.timeline;
    const head = wrapAll(child.closed ? closedLines(child, timeline) : detailLines(child, width - 1, timeline), width);
    if (!timeline) return { lines: head, anchors: new Map() };
    const seenAt = this.place.seenAt;
    if (!seenAt.has(child.name)) seenAt.set(child.name, view.seen?.(child.name));
    const seen = seenAt.get(child.name);
    const renderKey = `${key}\0${width}\0${timelineGit.version}\0${seen ?? ""}`;
    if (this.rendered?.key !== renderKey) this.rendered = { key: renderKey, ...timelineLines(timeline, width, undefined, view.now?.(), seen) };
    const top = head.length + 2;
    return {
      lines: [...head, "", `${BOLD}Timeline${RESET} ${dim("· oldest first")}`, ...this.rendered.lines],
      anchors: new Map([...this.rendered.anchors].map(([id, at]) => [id, at + top])),
      entries: this.rendered.entries.map((entry) => ({ ...entry, line: entry.line + top })),
    };
  }

  /** Goal, its criteria and the latest recap. */
  private goalLines(view: DashboardView, inner: number): string[] {
    const lines = view.goal
      ? [` ◎ ${oneLine(view.goal.objective)} ${dim(`· ${view.goal.status}${view.goal.ticket ? ` · ${view.goal.ticket}` : ""} · ${goalChecks(view.goal)}`)}`,
        ...view.goal.criteria.slice(0, 4).flatMap((criterion, i) => {
          // At most 3 rows a check, so the goal never squeezes out the child list.
          const rows = hangingWrap(`   ${view.goal?.accepted?.[i] ? `${PALETTE.done.ansi}✓${RESET}` : "•"} ${i + 1}. `, criterion, inner);
          return rows.length > 3 ? [...rows.slice(0, 2), `${rows[2]}…`] : rows;
        }),
        ...(view.goal.criteria.length > 4 ? [dim(`   … +${view.goal.criteria.length - 4} more`)] : []),
        ...(view.goal.leadMay?.length ? [dim(`   Lead may also: ${oneLine(view.goal.leadMay.join(", "))}`)] : [])]
      : [dim(" No goal · g to set one")];
    if (view.leadEdits) lines.push(`${PALETTE.question.ansi} ✎ ${view.leadEdits}${RESET}`);
    if (view.configError) lines.push(`${PALETTE.question.ansi} ⚠ ${view.configError}${RESET}`);
    lines.push(view.recap ? ` ↳ ${oneLine(view.recap)}` : dim(" ↳ No recap yet · /flock recap to write one"));
    return lines.map((line) => truncateToWidth(line, inner, "…"));
  }

  private listLines(view: DashboardView, child: DashboardChild | undefined, width: number, height: number): string[] {
    const items = this.items(view, child);
    const review = this.currentReview(child);
    const index = Math.max(0, items.findIndex((item) => item.child === child && item.review === review));
    const offset = Math.max(0, Math.min(index - height + 1, items.length - height));
    const lines = items.slice(offset, offset + height).map((item) => truncateToWidth(this.listLabel(view, item, child, review), width, "…"));
    return items.length > 1 ? lines : [...lines, dim(view.children.length ? " no match" : fit(width, () => ` ${flair(QUIPS.quietPond, "no children")}`))];
  }

  /** One list row, uncut: Home, a child, or a review of the selected `child`. */
  private listLabel(view: DashboardView, item: ListItem, child: DashboardChild | undefined, review: DashboardReview | undefined): string {
    // Unnumbered rows (closed, past 9) line up with the numbered ones.
    const keyed = view.children.some((item) => item.key);
    // DX-3: names line up whether or not a row has the unread `•`.
    const marks = view.children.some((item) => item.unread);
    const mark = item.child === child && item.review === review ? `${this.place.focus === "list" ? `${ACCENT}${BOLD}` : DIM}›${RESET}` : " ";
    // QO-2: Home's mark takes a glyph slot, so its name lines up with the children's.
    if (!item.child) return ` ${mark} ${keyed ? "   " : ""}${slot(HOME)} ${marks ? "  " : ""}Home`;
    if (item.review) return `   ${mark} ↳ ${item.review.line}`;
    const unread = item.child.unread ? `${BOLD}•${RESET} ` : marks ? "  " : "";
    const label = `${focusKeyTag(item.child.key, keyed)}${item.child.closed ? (unread ? `${dim(item.child.glyph)} ${unread}${dim(item.child.identity)}` : dim(`${item.child.glyph} ${item.child.identity}`)) : `${item.child.glyph} ${unread}${item.child.identity}`}`;
    return ` ${mark} ${label}`;
  }

  private keyBar(view: DashboardView, child: DashboardChild | undefined): string[] {
    const next = recommendedKey(child);
    const items = DASHBOARD_KEYS.map(({ label, action }) => {
      const word = action === "message" && child?.closed ? "reopen"
        : action === "focus" && child?.attention === "decision" ? "decide"
        : ACTION_WORDS[action]!;
      // The next step stands out: inverse in its state colour.
      if (action === next?.action) return `${PALETTE[next.phase].ansi}${INVERSE} ${label} ${word} ${RESET}`;
      return keyItem(label, word, keyEnabled(action, view, child));
    });
    const jumps = Object.entries(TAB_JUMPS).map(([key, tab]) => keyItem(key, TAB_TITLES[tab].toLowerCase()));
    return [...items, keyItem("/", "filter"), keyItem("y", "copy"), ...jumps, keyItem("?", "keys"), keyItem("Esc", this.place.filters.has("children") ? "clear filter" : this.place.focus === "list" ? "close" : "back")];
  }
}

/** The keys that act on the selected child. */
const CHILD_ACTIONS = new Set<DashboardAction>(["focus", "peek", "message", "answer", "cancel", "close", "askLead", "reviewNow"]);

/** `target` is in the component tree under `root` (pi-tui Containers keep theirs in `children`). */
function mounted(root: unknown, target: unknown): boolean {
  return root === target || (Array.isArray((root as { children?: unknown[] })?.children) && (root as { children: unknown[] }).children.some((child) => mounted(child, target)));
}

/** The text of the timeline's latest report with text. */
function latestReport(timeline: Timeline | undefined): string | undefined {
  const reports = timeline?.orders.flatMap((order) => order.events.flatMap((event) => (event.kind === "report" && event.text ? [event.text] : []))) ?? [];
  return reports.at(-1);
}

/** QO-1: every check of the goal accepted (and it has some): the trophy. */
const allAccepted = (goal: Pick<NonNullable<DashboardView["goal"]>, "criteria" | "accepted">) => goal.criteria.length > 0 && goal.criteria.every((_, i) => goal.accepted?.[i]);

/** Up to HOME_EVENTS of the latest flock events, oldest first. */
const latestEvents = (view: DashboardView): readonly FlockEvent[] => view.events?.().slice(-HOME_EVENTS) ?? [];

/** Whether a Goal tab key applies to the goal as it is: only `s` without one; checks while active; pause or resume. */
function goalKeyEnabled(action: DashboardAction, goal: DashboardView["goal"]): boolean {
  if (action === "goalSet") return true;
  if (!goal) return false;
  if (action === "goalCheck" || action === "goalComplete") return goal.status === "active";
  if (action === "goalToggle") return goal.status === "active" && goal.criteria.length > 0;
  if (action === "goalPause") return goal.status !== "complete";
  return true;
}

/** `p peek` in the key bar: the key bold in the accent, or all of it dim when it doesn't apply. */
const keyItem = (label: string, word: string, on = true) => (on ? `${ACCENT}${BOLD}${label}${RESET} ${word}` : dim(`${label} ${word}`));

/**
 * `[Children] Feed Worktrees Goal Settings Legend`, the current tab bold in the accent; `short`: the current one alone.
 * DX-10: a tab with a filter has it after its title: `[Children /api]`.
 */
function tabBar({ tab: current, filters }: Pick<DashboardPlace, "tab" | "filters">, short = false): string {
  const title = (name: DashboardTab) => `${prefixed(TAB_EMOJI[name], TAB_TITLES[name])}${filters.has(name) ? ` /${oneLine(filters.get(name)!)}` : ""}`;
  const tab = (name: DashboardTab) => (name === current ? `${ACCENT}${BOLD}[${title(name)}]${RESET}` : dim(title(name)));
  return short ? tab(current) : TABS.map(tab).join(" ");
}

/** The bottom edge while the filter line is open. */
const FILTER_HINT = "type to filter · Enter keep · Esc clear";

/** The switches on the top edge and in Home; flock mode's dot is in the title (`🦆 ● flock`). */
const switchesLine = (view: DashboardView) =>
  `${switchDot(view.autoSpawn)} autospawn | ${switchDot(!!view.autoClose)} autoclose | review ${reviewSwitch(view.reviewMode, view.reviewRounds)} ${dim("· , settings")}`;

/** What the Feed reads, from this frame's view. */
const feedSource = (view: DashboardView): FeedSource => ({
  events: view.events ?? (() => []),
  children: () => view.children.map((child) => child.name),
  seen: (child) => view.seen?.(child),
  since: view.eventsSince,
  now: view.now,
});

/** Key bar items packed into lines; an item never breaks across lines. */
function packKeys(items: string[], width: number): string[] {
  const lines: string[] = [];
  for (const item of items) {
    const last = lines.at(-1);
    if (last !== undefined && visibleWidth(last) + 2 + visibleWidth(item) <= width) lines[lines.length - 1] = `${last}  ${item}`;
    else lines.push(item);
  }
  return lines;
}


/** Home's Needs you row: the child, its state and the key for its next step. */
function needsLine(child: DashboardChild): string {
  const next = recommendedKey(child);
  return ` ${child.glyph} ${child.identity}  ${child.status}${next ? dim(`  → ${next.action === "focus" && child.attention === "decision" ? "f decide" : `${DASHBOARD_KEYS.find((key) => key.action === next.action)?.label} ${ACTION_WORDS[next.action]}`}`) : ""}`;
}

/** Boxed amber banner for an open question: who it is for, the full question, and the key to answer it. */
export function questionBanner(q: DashboardQuestion, width: number): string[] {
  const amber = PALETTE.question.ansi;
  const w = Math.max(16, width);
  const title = ` ${humanIds(q.id).toUpperCase()} ${q.audience === "user" ? "FOR YOU" : "FOR THE LEAD"} `;
  const row = (text: string) => `${amber}│${RESET} ${text}${" ".repeat(Math.max(0, w - 4 - visibleWidth(text)))} ${amber}│${RESET}`;
  return [
    `${amber}╭─${BOLD}${truncateToWidth(title, w - 3)}${RESET}${amber}${"─".repeat(Math.max(0, w - 3 - visibleWidth(title)))}╮${RESET}`,
    ...wrapTextWithAnsi(oneLine(q.question ?? "") || "(no question text)", w - 4).map(row),
    row(`${amber}${BOLD}${q.inPane ? "Press f to answer in its pane" : "Press a to answer"}${RESET}`),
    `${amber}╰${"─".repeat(w - 2)}╯${RESET}`,
  ];
}

/** RX-1: the dashboard keys that move a child waiting for its next step. */
export const WAITING_ACTIONS = "m send order · c close · f open pane · n ask lead";

/** RX-1: boxed banner for a child waiting for its next step: what it reported, its gist, and the keys that move it. */
export function waitingBanner(name: string, waiting: NonNullable<DashboardChild["waiting"]>, width: number): string[] {
  const colour = PALETTE.reported.ansi;
  const w = Math.max(16, width);
  const title = ` ✋ ${name} ${waiting.head} — the lead didn't reply `;
  const row = (text: string) => `${colour}│${RESET} ${text}${" ".repeat(Math.max(0, w - 4 - visibleWidth(text)))} ${colour}│${RESET}`;
  return [
    `${colour}╭─${BOLD}${truncateToWidth(title, w - 3)}${RESET}${colour}${"─".repeat(Math.max(0, w - 3 - visibleWidth(title)))}╮${RESET}`,
    ...(waiting.gist ? wrapTextWithAnsi(oneLine(waiting.gist), w - 4).slice(0, 3).map(row) : []),
    row(`${colour}${BOLD}${truncateToWidth(WAITING_ACTIONS, w - 4, "…")}${RESET}`),
    `${colour}╰${"─".repeat(w - 2)}╯${RESET}`,
  ];
}

const field = (name: string, value: string) => `${dim(name.padEnd(9))}${value}`;

/**
 * DT-1 header fields: the history (latest reported sha, model, times) from the cached timeline; for a live child its
 * branch and merge state from this frame's data, with the reported sha only while it is that branch's.
 */
function headerLines(child: DashboardChild, timeline: Timeline | undefined): string[] {
  const header = timeline && !child.closed ? {
    ...timeline.header,
    branch: child.branch ?? timeline.header.branch,
    commit: !child.branch || !timeline.header.branch || child.branch === timeline.header.branch ? timeline.header.commit : undefined,
    worktree: timeline.header.worktree && (child.merged === undefined ? "checking…" : child.merged ? "merged" : "unmerged"),
  } : timeline?.header;
  return [
    ...(child.cwd ? [field("cwd", displayPath(child.cwd))] : []),
    ...(header ? headerFields({ ...header, branch: header.branch ?? child.branch }).map(([name, value]) => field(name, value)) : child.branch ? [field("branch", child.branch)] : []),
  ];
}

/** A live child's head line in its details: glyph, identity, profile, state. */
const childHead = (child: DashboardChild) =>
  `${child.glyph} ${child.identity}${child.agent ? dim(` ${child.agent}`) : ""}  ${child.status}${child.reminded ? "  ⏰ reminder sent" : ""}`;
/** A closed child's head line. */
const closedHead = (child: DashboardChild) =>
  `${dim(`${child.glyph} ${child.identity}`)}${child.agent ? dim(` ${child.agent}`) : ""}  ${dim("closed")}${child.report ? `  ${child.report.chip}` : ""}${child.reviewChip ? `  ${child.reviewChip}` : ""}`;

function detailLines(child: DashboardChild, width: number, timeline?: Timeline): string[] {
  const asked = firstQuestion(child.questions);
  const lines = [
    ...(asked ? [...questionBanner(asked, width), ""] : child.waiting ? [...waitingBanner(child.name, child.waiting, width), ""] : []),
    childHead(child),
    ...(child.parked ? [dim(`${child.parked} · m send order · c close`)] : []),
    "",
    ...headerLines(child, timeline),
    ...(child.intent ? [field("intent", child.intent)] : []),
  ];
  // One line per open order, cut to the pane so the list stays compact.
  const open = openOrderIds(child);
  if (!open.length) lines.push(field("orders", dim("none")));
  open.forEach((id, i) => lines.push(truncateToWidth(field(i ? "" : "orders", orderLine(child, id)), width, "…")));
  if (child.goal) lines.push(field("goal", `◎ ${oneLine(child.goal)}`));
  lines.push(field("recap", child.recap ? `↳ ${child.recap.age ? dim(`${child.recap.age} · `) : ""}${oneLine(child.recap.text)}` : dim("↳ No recap yet")));
  if (child.snippet) lines.push(field("latest", dim(`↳ ${oneLine(child.snippet)}`)));
  // One question is in the banner; several are also listed.
  if (child.questions.length > 1) {
    lines.push("", `${PALETTE.question.ansi}${BOLD}Questions${RESET}`);
    for (const q of child.questions) {
      const to = q.audience === "user" ? ` ${PALETTE.question.ansi}${BOLD}→ YOU${RESET}` : "";
      const first = q.question?.split("\n").find((line) => line.trim());
      lines.push(` ${PALETTE.question.ansi}${humanIds(q.id)}${RESET}${q.re ? dim(` on ${humanIds(q.re)}`) : ""}${to}${first ? `  ${oneLine(first)}` : ""}`);
    }
  }
  return lines;
}

/** A closed child: what it was, its header, and how `m` reopens it; its timeline follows. */
function closedLines(child: DashboardChild, timeline?: Timeline): string[] {
  return [
    closedHead(child),
    "",
    ...headerLines(child, timeline),
    ...(child.intent ? [field("intent", child.intent)] : []),
    "",
    child.checkoutRemoved ? dim("checkout removed; spawn a fresh child") : `${ACCENT}${BOLD}m${RESET} reopens it in a new pane: same session, name and cwd.`,
  ];
}

/** `ctrl+alt+d` → `Ctrl+Alt+D`. */
const shortcutLabel = (key: string) => key.replace(/\b\w/g, (c) => c.toUpperCase());

const helpKey = (label: string, text: string) => `${ACCENT}${label.padEnd(8)}${RESET} ${text}`;

const QUACK_HELP = `${QUACK.duck} Quack Ops: , → emoji or /fl emoji off for plain text. git blame says it was the duck.`;
const QUACK_HELP_WIDTH = visibleWidth(QUACK_HELP);

/** The keys that work in every tab; last in each tab's `?` help. */
const globalHelp = (width = Infinity): string[] => [
  `${BOLD}Every tab${RESET}`,
  ...GLOBAL_KEYS.slice(0, -1).map(({ label, text }) => helpKey(label, text)),
  helpKey("Alt+1…9", "focus the pane of the child numbered 1… in the list and the panel, from anywhere in the lead"),
  helpKey("Esc", GLOBAL_KEYS.at(-1)!.text),
  // QO-1: the one git joke.
  // No room for it on one line: no joke (it has no plain form).
  ...(emojiOn() && width >= QUACK_HELP_WIDTH ? ["", dim(QUACK_HELP)] : []),
];

/** `?`: the tab's keys, then the ones every tab has; for Children first what to do in each state, and the review gate. */
function helpLines(tab: DashboardTab, width = Infinity): string[] {
  if (tab !== "children") {
    return [`${BOLD}${TAB_TITLES[tab]} keys${RESET}`, ...TAB_KEYS[tab].filter(({ key }) => key !== "k" && key !== "j").map(({ label, text }) => helpKey(label, text)), "", ...globalHelp(width)];
  }
  return [...childrenHelp(width), ...globalHelp(width)];
}

/**
 * `?` on Children: what to do in each state, the keys, the review gate. QO-2: its glyphs with emoji at any width the
 * Legend keeps them (a scrolled body), else all of it plain.
 */
function childrenHelp(width: number): string[] {
  const lines = () => [
    `${BOLD}What to do when a child…${RESET}`,
    ...NEXT_STEPS.map(({ phase, when, todo, swatch }) => `${PALETTE[phase].ansi}${glyphOf(swatch ?? PALETTE[phase])} ${when.padEnd(15)}${RESET} ${todo}`),
    dim("The highlighted key is the selected child's next step."),
    "",
    `${BOLD}Keys${RESET} ${dim("· unlit keys don't apply to the selection")}`,
    "",
    `${ACCENT}↑ ↓ j k${RESET}  in the list: select ${HOME} Home or a child; in the details: scroll a line (Home's: pick an event)`,
    helpKey("Enter →", "into the details; on a review line, its entry in the timeline, or its reviewer's pane while it runs; on a Home event, its timeline entry or its text in the Feed"),
    helpKey("← Esc", "from the details back to the list; each child keeps its scroll position"),
    helpKey("PgUp/Dn", "scroll the details or this help from either side; ⇧↑↓ a line, Home/End to the top or bottom"),
    ...DASHBOARD_KEYS.map(({ label, action, text }) => {
      const shortcut = (TOGGLE_SHORTCUTS as Partial<Record<string, { key: string }>>)[action]?.key;
      return helpKey(label, `${text}${shortcut ? ` · ${shortcutLabel(shortcut)}` : ""}`);
    }),
    ...TAB_KEYS.children.filter(({ key }) => key === "/" || key === "y").map(({ label, text }) => helpKey(label, text)),
    "",
    `${BOLD}Review gate${RESET} ${dim("· v cycles off → ask → auto → always; a review is always a reviewer agent's session")}`,
    helpKey("off", "no gate; r still reviews by hand"),
    helpKey("ask", `done work with new commits waits for your decision (${glyphOf(REVIEW_PALETTE.decision)} ${REVIEW_PALETTE.decision.word})`),
    helpKey("auto", `the report goes on; the lead decides with subagent_review (${glyphOf(REVIEW_PALETTE.lead)} ${REVIEW_PALETTE.lead.word})`),
    helpKey("always", "a reviewer starts by itself; after 3 rounds of one child it asks you again"),
    dim("REVIEW? dialog: Enter review · e note · d diff · l lead decides · s skip · a always · Esc skip"),
    "",
  ];
  return emojiOn() && width < LEGEND_EMOJI_WIDTH ? plainly(lines) : lines();
}

/** Open the dashboard overlay at `place` (DX-9); resolves with the picked action, or undefined on Esc. */
export function showDashboard(ctx: ExtensionContext, view: () => DashboardView, place: DashboardPlace, deps: DashboardDeps = {}): Promise<DashboardPick | undefined> {
  let dashboard: FlockDashboard | undefined;
  return ctx.ui.custom<DashboardPick | undefined>(
    (tui, _theme, _keys, done) => (dashboard = new FlockDashboard(tui, view, done, place, deps)),
    { overlay: true, overlayOptions: { width: "90%", maxHeight: "80%", anchor: "center" }, onHandle: (handle) => dashboard?.attach(handle) },
  );
}
