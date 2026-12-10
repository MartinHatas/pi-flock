import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type KeyId } from "@earendil-works/pi-tui";
import { ACCENT, PALETTE, paintReviewMode, RESET, REPORTED_PALETTE, REVIEW_PALETTE, type StatePhase } from "./palette.ts";
import { displayPath, hangingWrap, humanIds, oneLine } from "./display.ts";
import { frameEdge } from "./frame.ts";
import { goalChecks, type Goal } from "./goal.ts";
// Cyclic with flock-command.ts: TOGGLE_SHORTCUTS is read only at render time, never at module load.
import { TOGGLE_SHORTCUTS } from "./flock-command.ts";
import { headerFields, timelineGit, timelineLines, type Timeline } from "./timeline.ts";
import type { FlockEvent } from "./events.ts";
import { FlockFeed, type FeedSource } from "./feed.ts";

/**
 * `/flock` dashboard: a focused overlay with the child list on the left, the
 * selected child's details on the right, the goal on top and a key bar below.
 * It only picks an action; flock-command.ts runs it (and its sub-dialogs), then
 * reopens the dashboard on the same child. DT-1: the details end in the child's timeline (timeline.ts), built once per
 * selection or change, never per frame. DT-2: two focuses: the list (↑↓ select) and the details (↑↓ scroll); Enter/→
 * moves into the details, ←/Esc back; `f` focuses the child's pane from either.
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
  /** Painted review chip in its swatch: `◆ review?`, `◉ reviewing rv-2`, `✗ BLOCK 1·P0` (review.ts reviewState). */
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
 * One review of a child: `line` is painted (`rv-2 r2 @abc1234 ✗ BLOCK 1·P0 2·P1 · 3m`); `running`: its reviewer's
 * name while its pane is live; `findings`: its P0/P1 headlines.
 */
export type DashboardReview = { id: string; line: string; running?: string; findings: string[] };
export type DashboardView = {
  /** Painted title: duck, goal badge, state counts. */
  title: string;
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
};

/** `ask ×1`, `always ×∞`: the review switch, its round cap after a gate that is on. */
export const reviewSwitch = (mode: string | undefined, rounds: number | undefined) =>
  `${paintReviewMode(mode)}${mode && mode !== "off" && rounds ? ` ×${rounds === Infinity ? "∞" : rounds}` : ""}`;

/** `decide`: `f` on a child whose done work waits for your review decision. */
export type DashboardAction = "focus" | "peek" | "message" | "answer" | "cancel" | "close" | "askLead" | "reviewNow" | "worktrees" | "goal" | "spawn" | "legend" | "flock" | "autospawn" | "autoclose" | "review" | "settings" | "decide";
/** The switches o/u/d/v flip in place; false when it must close first (delegate off asks). */
export type DashboardToggle = (toggle: "flock" | "autospawn" | "autoclose" | "review") => boolean;
export type DashboardPick = { action: DashboardAction; name?: string };

type Key = { key: KeyId; label: string; action: DashboardAction | "help" | "feed"; text: string };
export const DASHBOARD_KEYS: Key[] = [
  { key: "f", label: "f", action: "focus", text: "focus the child's pane, from the list or the details; on a review? child, its review decision" },
  { key: "p", label: "p", action: "peek", text: "peek at the child's screen" },
  { key: "m", label: "m", action: "message", text: "send an order or info; reopens a closed child" },
  { key: "a", label: "a", action: "answer", text: "answer the child's question to the lead" },
  { key: "x", label: "x", action: "cancel", text: "cancel the current order (asks first)" },
  { key: "c", label: "c", action: "close", text: "close the child (asks first)" },
  { key: "n", label: "n", action: "askLead", text: "ask the lead for the next step of a child waiting for one (once per lead run)" },
  { key: "r", label: "r", action: "reviewNow", text: "review now: a reviewer checks the commit of the child's last report (else its checkout's HEAD), in any review mode" },
  { key: "w", label: "w", action: "worktrees", text: "list flock worktrees, prune merged, clean ones (asks first)" },
  { key: "g", label: "g", action: "goal", text: "set, check, pause or complete the goal" },
  { key: "s", label: "s", action: "spawn", text: "spawn an agent" },
  { key: "l", label: "l", action: "legend", text: "what the colours mean" },
  { key: "o", label: "o", action: "flock", text: "delegate on/off (flock mode): on, the lead hands work to children; off, a plain pi session" },
  { key: "u", label: "u", action: "autospawn", text: "autospawn on/off: new launches skip the approval preview" },
  { key: "d", label: "d", action: "autoclose", text: "autoclose on/off: a child closes once it reports done" },
  { key: "v", label: "v", action: "review", text: "review gate off → ask → auto → always: who decides whether a reviewer checks a child's done work with new commits (nobody, you, the lead, always); ×N on the switches line: reviews per fix loop, set with /flock review rounds <n|unlimited>" },
  { key: ",", label: ",", action: "settings", text: "settings panel: delegate, autospawn, autoclose, review, rounds, recap and transcript; ←→ change the review mode either way and the rounds" },
  { key: "e", label: "e", action: "feed", text: "feed: every flock event, newest at the bottom (unseen in bold); c filters by child, k by kind, Enter opens the event's timeline entry or its full text; e or Esc back" },
  { key: "?", label: "?", action: "help", text: "this key help" },
];
const ACTION_WORDS: Record<Key["action"] | "decide", string> = {
  focus: "focus", peek: "peek", message: "message", answer: "answer", cancel: "cancel", close: "close", askLead: "ask lead", reviewNow: "review", worktrees: "worktrees",
  goal: "goal", spawn: "spawn", legend: "legend", flock: "delegate", autospawn: "autospawn", autoclose: "autoclose", review: "review gate", settings: "settings", feed: "feed", help: "keys",
  decide: "decide",
};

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
export function attentionSwatch(attention: Attention): { glyph: string; ansi: string } {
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
export const NEXT_STEPS: Array<{ phase: StatePhase; when: string; todo: string; glyph?: string }> = [
  { phase: "question", when: `${PALETTE.question.word} you`, todo: "f → answer the dialog in its pane" },
  { phase: "question", when: `${PALETTE.question.word} the lead`, todo: "nothing: the lead answers; a answers it yourself" },
  { phase: "approval", when: PALETTE.approval.word, todo: "f → approve or cancel its launch in its pane" },
  { phase: "question", glyph: REVIEW_PALETTE.decision.glyph, when: REVIEW_PALETTE.decision.word, todo: "f → decide whether a reviewer checks it" },
  { phase: "failed", glyph: REVIEW_PALETTE.block.glyph, when: REVIEW_PALETTE.block.word, todo: "m → send the findings back (the lead usually does)" },
  { phase: "reported", glyph: REPORTED_PALETTE.waiting.glyph, when: "waiting for next step", todo: "the lead didn't reply: m sends an order, c closes it, f reads its pane, n asks the lead" },
  { phase: "working", glyph: REPORTED_PALETTE.reading.glyph, when: REPORTED_PALETTE.reading.word, todo: "nothing: the lead's run has its report" },
  { phase: "working", glyph: REPORTED_PALETTE.queued.glyph, when: REPORTED_PALETTE.queued.word, todo: "nothing: the lead's next message is on its way" },
  { phase: "ready", glyph: REPORTED_PALETTE.parked.glyph, when: REPORTED_PALETTE.parked.word, todo: "nothing: the lead answered with an info and waits on purpose; m sends an order, c closes it" },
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

/** Lines wrapped to `width`; an empty line stays one. */
const wrapAll = (lines: string[], width: number) => lines.flatMap((line) => (line ? wrapTextWithAnsi(line, Math.max(1, width)) : [""]));

/** A list entry: a child, or one of the selected child's reviews nested under it. */
type ListItem = { child: DashboardChild; review?: DashboardReview };

export class FlockDashboard {
  private selected: string | undefined;
  /** A review line of the selected child, picked with ↑↓ below it. */
  private selectedReview: string | undefined;
  private help = false;
  /** DT-2: which side the keys drive: the list (↑↓ select) or the details (↑↓ scroll). The list on open. */
  private focus: "list" | "detail" = "list";
  /** The details/help column scrolls on its own; each child keeps its position while the dashboard is open, `?` starts at the top. */
  private offsets = new Map<string, number>();
  private detailPage = 1;
  /** What the details show (a child's name, `?` for the help), as last rendered: the key of its scroll position. */
  private detailKey = "";
  /** The last render was under NARROW_WIDTH: the list, its review rows included, is hidden. */
  private narrow = false;
  /** DT-1: Enter on a finished review line (or a feed event) scrolls the details to its timeline entry on the next render: the first of these anchors there is. */
  private jump: string[] | undefined;
  /** The selected child's timeline, built when its key (child, lead session leaf, open orders, report, reviews) changes. */
  private built: { key: string; timeline?: Timeline } | undefined;
  /** Its rendered lines, per width and finished git reads. */
  private rendered: { key: string; lines: string[]; anchors: Map<string, number> } | undefined;
  /** DX-2: the Feed, while `e` shows it instead of the list and details. */
  private feed: FlockFeed | undefined;
  /** DX-3: the child whose details are in focus, and the timer that marks it seen after SEEN_MS. */
  private viewing: { name: string; timer: ReturnType<typeof setTimeout> } | undefined;
  /** DX-3: each child's lastSeen when its details first showed in this dashboard: where its `── new ──` rule goes. */
  private readonly seenAt = new Map<string, number | undefined>();
  private readonly tui: { requestRender(): void; terminal: { rows: number } };
  private readonly view: () => DashboardView;
  private readonly done: (pick: DashboardPick | undefined) => void;
  private readonly toggle: DashboardToggle | undefined;

  constructor(
    tui: { requestRender(): void; terminal: { rows: number } },
    view: () => DashboardView,
    done: (pick: DashboardPick | undefined) => void,
    selected?: string,
    toggle?: DashboardToggle,
  ) {
    this.tui = tui;
    this.view = view;
    // A child shown for less than SEEN_MS when the dashboard closes isn't seen.
    this.done = (pick) => {
      this.watchSeen(undefined, undefined);
      done(pick);
    };
    this.selected = selected;
    this.toggle = toggle;
    // A commit range read in the background repaints the open dashboard.
    timelineGit.changed = () => tui.requestRender();
  }

  invalidate() {}

  /** Pi can drop the overlay without `done` (reload, session switch): a pending seen timer goes with it. */
  dispose() {
    this.watchSeen(undefined, undefined);
  }

  /** The selected child; on open (or when it has gone) the one that most needs the user, else the first. */
  private current(view: DashboardView): DashboardChild | undefined {
    return view.children.find((child) => child.name === this.selected) ?? mostUrgent(view.children) ?? view.children[0];
  }

  /** The selected review line of `child`, if one is picked, still there and shown (not in a collapsed list). */
  private currentReview(child: DashboardChild | undefined): DashboardReview | undefined {
    return this.narrow ? undefined : child?.reviews?.find((review) => review.id === this.selectedReview);
  }

  /** The list: every child, the selected one followed by its reviews; a collapsed list has no review rows to select. */
  private items(view: DashboardView, child: DashboardChild | undefined): ListItem[] {
    return view.children.flatMap((item) => [{ child: item }, ...(item === child && !this.narrow ? (item.reviews ?? []).map((review) => ({ child: item, review })) : [])]);
  }

  handleInput(data: string) {
    const view = this.view();
    const child = this.current(view);
    const detail = this.focus === "detail";
    // Item 15 (rv-17): the overlay has the keyboard, so Pi's Alt+N shortcuts never fire here; same focus as `f`'s pane.
    const numbered = view.children.find((item) => item.key && matchesKey(data, `alt+${item.key}` as KeyId));
    if (numbered) return this.done({ action: "focus", name: numbered.name });
    if (this.feed) return this.feedInput(view, data);
    if (detail && (matchesKey(data, "escape") || matchesKey(data, "left"))) {
      this.focus = "list";
      return this.tui.requestRender();
    }
    if (matchesKey(data, "escape")) return this.done(undefined);
    const up = matchesKey(data, "up") || data === "k";
    const down = matchesKey(data, "down") || data === "j";
    const scroll = matchesKey(data, "pageUp") ? -this.detailPage : matchesKey(data, "pageDown") ? this.detailPage
      : matchesKey(data, "shift+up") || (detail && up) ? -1 : matchesKey(data, "shift+down") || (detail && down) ? 1
      : matchesKey(data, "home") ? -Infinity : matchesKey(data, "end") ? Infinity : 0;
    if (scroll) {
      this.offsets.set(this.detailKey, Math.max(0, (this.offsets.get(this.detailKey) ?? 0) + scroll));
      return this.tui.requestRender();
    }
    if (matchesKey(data, "enter") || (!detail && matchesKey(data, "right"))) {
      // A review line: its reviewer's pane while it runs, else its entry in the timeline.
      const review = this.currentReview(child);
      if (review?.running && matchesKey(data, "enter")) return this.done({ action: "focus", name: review.running });
      if (review) this.jump = [review.id];
      this.focus = "detail";
      return this.tui.requestRender();
    }
    if (up || down) {
      const items = this.items(view, child);
      const review = this.currentReview(child);
      const index = items.findIndex((item) => item.child === child && item.review === review);
      const next = items[Math.max(0, Math.min(items.length - 1, index + (up ? -1 : 1)))];
      this.selected = next?.child.name;
      this.selectedReview = next?.review?.id;
      return this.tui.requestRender();
    }
    const key = DASHBOARD_KEYS.find((item) => matchesKey(data, item.key) || data === item.key);
    if (!key || !keyEnabled(key.action, view, child)) return;
    if (key.action === "feed") {
      this.feed = new FlockFeed();
      return this.tui.requestRender();
    }
    if (key.action === "help") {
      this.help = !this.help;
      if (this.help) this.offsets.delete("?");
      return this.tui.requestRender();
    }
    // FS-1: the switches flip in place; delegate off that asks first closes the dashboard for its dialog.
    const toggle = key.action === "flock" || key.action === "autospawn" || key.action === "autoclose" || key.action === "review" ? key.action : undefined;
    if (toggle && this.toggle?.(toggle)) return this.tui.requestRender();
    // A held decision: its dialog.
    if (key.action === "focus" && child?.attention === "decision") return this.done({ action: "decide", name: child.name });
    this.done({ action: key.action, ...(child ? { name: child.name } : {}) });
  }

  /** The Feed's keys: `e`/Esc back to the children; Enter on an event of a child with an id opens its timeline there. */
  private feedInput(view: DashboardView, data: string) {
    if (matchesKey(data, "escape") || data === "e") {
      this.feed = undefined;
      return this.tui.requestRender();
    }
    const jump = this.feed?.handleInput(feedSource(view), data)?.jump;
    if (jump) {
      this.feed = undefined;
      this.selected = jump.child;
      this.selectedReview = undefined;
      this.focus = "detail";
      // A report: its own entry, else its order's latest report, else the order.
      this.jump = jump.kind === "report" ? [...(jump.envelope ? [`report:${jump.envelope}`] : []), `report:${jump.re}`, jump.re] : [jump.re];
      // The rule stays where it was before this visit.
      if (!this.seenAt.has(jump.child)) this.seenAt.set(jump.child, view.seen?.(jump.child));
      view.markSeen?.(jump.child);
    }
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

  render(width: number): string[] {
    if (width < 4) return [];
    // Set first: the key bar and the list read it.
    this.narrow = width < NARROW_WIDTH;
    const view = this.view();
    if (this.feed) {
      this.watchSeen(view, undefined);
      return this.renderFeed(view, this.feed, width);
    }
    const child = this.current(view);
    this.selected = child?.name;
    this.watchSeen(view, this.focus === "detail" && !this.help ? child?.name : undefined);
    const inner = width - 2;
    const height = Math.max(12, Math.floor(this.tui.terminal.rows * 0.8));
    const row = (text: string) => `${ACCENT}│${RESET}${truncateToWidth(text, inner, "…", true)}${ACCENT}│${RESET}`;
    // DT-2: the focused side's edges and title in the accent, the other's dimmed.
    const listOn = this.focus === "list";
    const side = (span: number, label: string, on: boolean) => {
      const colour = on ? ACCENT : DIM;
      return truncateToWidth(`${colour}${label ? `─ ${on ? BOLD : ""}${label}${RESET}${colour} ` : ""}${"─".repeat(Math.max(0, span))}${RESET}`, Math.max(0, span), "");
    };
    const edge = (on: boolean) => `${on ? ACCENT : DIM}│${RESET}`;

    // Flock mode's dot is in the title (`🦆 ● flock`), so the switches leave it out.
    const switches = `${dot(view.autoSpawn)} autospawn | ${dot(!!view.autoClose)} autoclose | review ${reviewSwitch(view.reviewMode, view.reviewRounds)} ${dim("· , settings")}`;
    const top = frameEdge(view.title, switches, width, "╭╮");

    const head = this.goalLines(view, inner).map(row);
    const keys = packKeys(this.keyBar(view, child), inner - 1).map((line) => row(` ${line}`));
    // DT-1: under 70 columns the list collapses (↑↓ still select) so the timeline keeps the width.
    const narrow = this.narrow;
    // The list takes 12–32 columns, but always leaves the details at least 2.
    const leftWidth = narrow ? 0 : Math.max(0, Math.min(Math.max(12, Math.min(32, Math.floor(inner * 0.3))), inner - 3));
    const rightWidth = narrow ? inner : inner - leftWidth - 1;
    const bodyHeight = Math.max(3, height - 2 - head.length - 2 - keys.length);
    const left = this.listLines(view, child, leftWidth, bodyHeight);
    const detailWidth = Math.max(1, rightWidth - 1);
    const { lines: details, anchors } = this.help ? { lines: wrapAll(helpLines(), detailWidth), anchors: new Map<string, number>() } : this.details(view, child, detailWidth);
    this.detailKey = this.help ? "?" : child?.name ?? "";
    const jumped = this.jump && !this.help ? this.jump.map((key) => anchors.get(key)).find((line) => line !== undefined) : undefined;
    this.jump = undefined;
    this.detailPage = bodyHeight;
    const offset = Math.max(0, Math.min(jumped ?? this.offsets.get(this.detailKey) ?? 0, details.length - bodyHeight));
    this.offsets.set(this.detailKey, offset);
    const right = details.slice(offset, offset + bodyHeight);
    const body = Array.from({ length: bodyHeight }, (_, i) => narrow
      ? `${ACCENT}│${RESET}${truncateToWidth(` ${right[i] ?? ""}`, rightWidth, "…", true)}${ACCENT}│${RESET}`
      : `${edge(listOn)}${truncateToWidth(left[i] ?? "", leftWidth, "…", true)}${ACCENT}│${RESET}${truncateToWidth(` ${right[i] ?? ""}`, rightWidth, "…", true)}${edge(!listOn)}`);
    const scrolls = details.length > bodyHeight;
    const lines = `${offset + 1}–${offset + right.length}${narrow ? "/" : " of "}${details.length}`;
    const enter = this.currentReview(child)?.running ? "Enter reviewer pane" : "Enter details";
    // Narrow: shorter, the position first; Esc stays on the key bar.
    const hint = narrow
      ? listOn
        ? `↑↓ ${child ? `${view.children.indexOf(child) + 1}/${view.children.length} · ` : ""}${scrolls ? `${lines} · ` : ""}${enter} · f focus pane`
        : `${scrolls ? `${lines} · ` : ""}↑↓ PgUp/Dn Home/End · ← back · f focus pane`
      : listOn
        ? `↑↓ select · ${enter} · f focus pane · ${scrolls ? `PgUp/Dn ⇧↑↓ Home/End scroll ${lines} · ` : ""}Esc close`
        : `↑↓ scroll · PgUp/Dn page · Home/End · ← back · f focus pane${scrolls ? ` · ${lines}` : ""}`;
    const bottom = frameEdge(dim(hint), "", width, "╰╯");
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

  /** DX-2: the frame, goal and switches as always, the Feed for a body, its keys below. */
  private renderFeed(view: DashboardView, feed: FlockFeed, width: number): string[] {
    const inner = width - 2;
    const height = Math.max(12, Math.floor(this.tui.terminal.rows * 0.8));
    const row = (text: string) => `${ACCENT}│${RESET}${truncateToWidth(text, inner, "…", true)}${ACCENT}│${RESET}`;
    const switches = `${dot(view.autoSpawn)} autospawn | ${dot(!!view.autoClose)} autoclose | review ${reviewSwitch(view.reviewMode, view.reviewRounds)} ${dim("· , settings")}`;
    const head = this.goalLines(view, inner).map(row);
    const key = (label: string, word: string) => `${ACCENT}${BOLD}${label}${RESET} ${word}`;
    const keys = packKeys([key("c", `child: ${feed.child ?? "all"}`), key("k", `kind: ${feed.kind}`), key("Enter", "open"), key("e", "back"), key("Esc", "back")], inner - 1).map((line) => row(` ${line}`));
    const bodyHeight = Math.max(3, height - 2 - head.length - 2 - keys.length);
    const body = feed.render(feedSource(view), inner - 1, bodyHeight);
    const title = feed.title();
    return [
      frameEdge(view.title, switches, width, "╭╮"),
      ...head,
      `${ACCENT}├─ ${BOLD}${truncateToWidth(title, Math.max(0, inner - 3), "…")}${RESET}${ACCENT} ${"─".repeat(Math.max(0, inner - 3 - visibleWidth(title)))}┤${RESET}`,
      ...Array.from({ length: bodyHeight }, (_, i) => row(` ${body[i] ?? ""}`)),
      `${ACCENT}├${"─".repeat(inner)}┤${RESET}`,
      ...keys,
      frameEdge(dim(feed.hint()), "", width, "╰╯"),
    ].map((line) => truncateToWidth(line, width));
  }

  /** The selected child's details: its header and live state, then its timeline (cached; anchors shifted under the header). */
  private details(view: DashboardView, child: DashboardChild | undefined, width: number): { lines: string[]; anchors: Map<string, number> } {
    if (!child) return { lines: wrapAll(emptyLines(view), width), anchors: new Map() };
    const key = [child.name, child.closed ? "closed" : "", view.stamp ?? "", openOrderIds(child).join(","), child.report?.chip ?? "",
      (child.reviews ?? []).map((review) => `${review.id}:${review.running ?? ""}`).join(",")].join("|");
    if (this.built?.key !== key) this.built = { key, timeline: view.timeline?.(child.name) };
    const timeline = this.built.timeline;
    const head = wrapAll(child.closed ? closedLines(child, timeline) : detailLines(child, width - 1, timeline), width);
    if (!timeline) return { lines: head, anchors: new Map() };
    if (!this.seenAt.has(child.name)) this.seenAt.set(child.name, view.seen?.(child.name));
    const seen = this.seenAt.get(child.name);
    const renderKey = `${key}\0${width}\0${timelineGit.version}\0${seen ?? ""}`;
    if (this.rendered?.key !== renderKey) this.rendered = { key: renderKey, ...timelineLines(timeline, width, undefined, undefined, seen) };
    const top = head.length + 2;
    return {
      lines: [...head, "", `${BOLD}Timeline${RESET} ${dim("· oldest first")}`, ...this.rendered.lines],
      anchors: new Map([...this.rendered.anchors].map(([id, at]) => [id, at + top])),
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
    if (!view.children.length) return [dim(" no children")];
    const items = this.items(view, child);
    const review = this.currentReview(child);
    const index = Math.max(0, items.findIndex((item) => item.child === child && item.review === review));
    const offset = Math.max(0, Math.min(index - height + 1, items.length - height));
    // Unnumbered rows (closed, past 9) line up with the numbered ones.
    const keyed = view.children.some((item) => item.key);
    // DX-3: names line up whether or not a row has the unread `•`.
    const marks = view.children.some((item) => item.unread);
    return items.slice(offset, offset + height).map((item) => {
      const mark = item.child === child && item.review === review ? `${this.focus === "list" ? `${ACCENT}${BOLD}` : DIM}›${RESET}` : " ";
      if (item.review) return truncateToWidth(`   ${mark} ↳ ${item.review.line}`, width, "…");
      const unread = item.child.unread ? `${BOLD}•${RESET} ` : marks ? "  " : "";
      const label = `${focusKeyTag(item.child.key, keyed)}${item.child.closed ? (unread ? `${dim(item.child.glyph)} ${unread}${dim(item.child.identity)}` : dim(`${item.child.glyph} ${item.child.identity}`)) : `${item.child.glyph} ${unread}${item.child.identity}`}`;
      return truncateToWidth(` ${mark} ${label}`, width, "…");
    });
  }

  private keyBar(view: DashboardView, child: DashboardChild | undefined): string[] {
    const next = recommendedKey(child);
    const items = DASHBOARD_KEYS.map(({ label, action }) => {
      const word = action === "message" && child?.closed ? "reopen"
        : action === "focus" && child?.attention === "decision" ? "decide"
        : ACTION_WORDS[action];
      // The next step stands out: inverse in its state colour.
      if (action === next?.action) return `${PALETTE[next.phase].ansi}${INVERSE} ${label} ${word} ${RESET}`;
      return keyEnabled(action, view, child) ? `${ACCENT}${BOLD}${label}${RESET} ${word}` : dim(`${label} ${word}`);
    });
    return [...items, `${ACCENT}${BOLD}Esc${RESET} ${this.focus === "list" ? "close" : "back"}`];
  }
}

/** What the Feed reads, from this frame's view. */
const feedSource = (view: DashboardView): FeedSource => ({
  events: view.events ?? (() => []),
  children: () => view.children.map((child) => child.name),
  seen: (child) => view.seen?.(child),
  since: view.eventsSince,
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

const dot = (on: boolean) => (on ? `${PALETTE.done.ansi}●${RESET}` : `${DIM}○${RESET}`);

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

function detailLines(child: DashboardChild, width: number, timeline?: Timeline): string[] {
  const asked = firstQuestion(child.questions);
  const lines = [
    ...(asked ? [...questionBanner(asked, width), ""] : child.waiting ? [...waitingBanner(child.name, child.waiting, width), ""] : []),
    `${child.glyph} ${child.identity}${child.agent ? dim(` ${child.agent}`) : ""}  ${child.status}${child.reminded ? "  ⏰ reminder sent" : ""}`,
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
    `${dim(`${child.glyph} ${child.identity}`)}${child.agent ? dim(` ${child.agent}`) : ""}  ${dim("closed")}${child.report ? `  ${child.report.chip}` : ""}`,
    "",
    ...headerLines(child, timeline),
    ...(child.intent ? [field("intent", child.intent)] : []),
    "",
    child.checkoutRemoved ? dim("checkout removed; spawn a fresh child") : `${ACCENT}${BOLD}m${RESET} reopens it in a new pane: same session, name and cwd.`,
  ];
}

function emptyLines(view: DashboardView): string[] {
  return [
    view.goal ? `◎ ${oneLine(view.goal.objective)}` : dim("No goal yet · g to set one"),
    "",
    view.flockOn ? `Spawn agent ${ACCENT}${BOLD}(s)${RESET}` : dim("Flock mode is off · o to turn it on"),
  ];
}

/** `ctrl+alt+d` → `Ctrl+Alt+D`. */
const shortcutLabel = (key: string) => key.replace(/\b\w/g, (c) => c.toUpperCase());

function helpLines(): string[] {
  return [
    `${BOLD}What to do when a child…${RESET}`,
    ...NEXT_STEPS.map(({ phase, when, todo, glyph }) => `${PALETTE[phase].ansi}${glyph ?? PALETTE[phase].glyph} ${when.padEnd(15)}${RESET} ${todo}`),
    dim("The highlighted key is the selected child's next step."),
    "",
    `${BOLD}Keys${RESET} ${dim("· unlit keys don't apply to the selection")}`,
    "",
    `${ACCENT}↑ ↓ j k${RESET}  in the list: select a child; in the details: scroll a line`,
    `${ACCENT}${"Enter →".padEnd(8)}${RESET} into the details; on a review line, its entry in the timeline, or its reviewer's pane while it runs`,
    `${ACCENT}${"← Esc".padEnd(8)}${RESET} from the details back to the list; each child keeps its scroll position`,
    `${ACCENT}${"PgUp/Dn".padEnd(8)}${RESET} scroll the details or this help from either side; ⇧↑↓ a line, Home/End to the top or bottom`,
    `${ACCENT}${"Alt+1…9".padEnd(8)}${RESET} focus the pane of the child numbered 1… in the list and the panel, from anywhere in the lead`,
    ...DASHBOARD_KEYS.map(({ label, action, text }) => {
      const shortcut = (TOGGLE_SHORTCUTS as Partial<Record<string, { key: string }>>)[action]?.key;
      return `${ACCENT}${label.padEnd(8)}${RESET} ${text}${shortcut ? ` · ${shortcutLabel(shortcut)}` : ""}`;
    }),
    "",
    `${BOLD}Review gate${RESET} ${dim("· v cycles off → ask → auto → always; a review is always a reviewer agent's session")}`,
    `${ACCENT}${"off".padEnd(8)}${RESET} no gate; r still reviews by hand`,
    `${ACCENT}${"ask".padEnd(8)}${RESET} done work with new commits waits for your decision (${REVIEW_PALETTE.decision.glyph} ${REVIEW_PALETTE.decision.word})`,
    `${ACCENT}${"auto".padEnd(8)}${RESET} the report goes on; the lead decides with subagent_review (${REVIEW_PALETTE.lead.glyph} ${REVIEW_PALETTE.lead.word})`,
    `${ACCENT}${"always".padEnd(8)}${RESET} a reviewer starts by itself; after 3 rounds of one child it asks you again`,
    dim("REVIEW? dialog: Enter review · e note · d diff · l lead decides · s skip · a always · Esc skip"),
    "",
    `${ACCENT}${"Esc".padEnd(8)}${RESET} close the dashboard (from the list)`
  ];
}

/** Open the dashboard overlay; resolves with the picked action, or undefined on Esc. */
export function showDashboard(ctx: ExtensionContext, view: () => DashboardView, selected?: string, toggle?: DashboardToggle): Promise<DashboardPick | undefined> {
  return ctx.ui.custom<DashboardPick | undefined>(
    (tui, _theme, _keys, done) => new FlockDashboard(tui, view, done, selected, toggle),
    { overlay: true, overlayOptions: { width: "90%", maxHeight: "80%", anchor: "center" } },
  );
}
