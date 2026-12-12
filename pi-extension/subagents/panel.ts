import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { PULSE_INTERVAL_MS, readRecapUpdate, recapAge, SPINNER_FRAMES, SPINNER_INTERVAL_MS } from "./progress.ts";
import { fitsWithBits, frameEdge, frameEdgeBits, frameRow, lineWithBits } from "./frame.ts";
import { footerBits } from "./footer.ts";
import { emojiOn, fitted, flair, glyphsOn, plainGlyphs, plainly, prefixed, QUACK, QUIPS, sameLayout, slot } from "./flair.ts";
import { glyphOf, LEGEND_EMOJI_WIDTH, paint, telegramSwitch, type TelegramSwitch, paintReview, paintReviewMode, PALETTE, reducedMotion, REPORTED_PALETTE, REVIEW_PALETTE, REVIEW_CAP_TEXT, reviewGlyph, stillMotion, switchDot, type ReportedStep, type ReviewPhase, type StatePhase } from "./palette.ts";
import { goalBadgeLabel, goalChecks, type Goal } from "./goal.ts";
import { attentionSwatch, firstQuestion, focusKeyTag, mostUrgent, reviewSwitch, urgency, type Attention, type DashboardReview, type DashboardView } from "./flock-dashboard.ts";
import { hasActiveReminder } from "./reminders.ts";
import { paneBadge, setChildReviewMark, setChildStepMark, syncLeadAttention } from "./tmux.ts";
import { humanIds, modelText, oneLine } from "./display.ts";
import { reportGist } from "./child-report.ts";
import { branchPatternProblem, classifyStatus, formatElapsedDuration, silentToolMs, type StatusSnapshot } from "./status.ts";
import { REPORT_BADGES } from "./renderers.ts";
import { canAskLead, childReportSeq, currentOrderGoal, openOrders, openOrdersLabel, recordReply, reportedStep } from "./orders.ts";
import { inboxPending } from "./child-inbox.ts";
import { childReviews, recordState, reviewerOf, reviewHoldsClose, reviewModel, reviewRecord, reviewState, type ReviewState } from "./review.ts";
import type { ClosedChild } from "./session.ts";
import { isWorktreeMerged, runGit } from "./worktree.ts";
import { childTimeline } from "./timeline.ts";
import { eventsStartedAt, flockEvents, hasUnread, lastSeen, markAllSeen, markSeen, unreadChildren } from "./events.ts";
import {
  live,
  refreshChildPhases,
  runningSubagents,
  statusConfig,
  stopTimer,
  WIDGET_INTERVAL_KEY,
  type RunningSubagent,
} from "./state.ts";

/** Dim grey for secondary widget text (snippets); state colours come from PALETTE. */
const ICON_DIM = PALETTE.ready.ansi;
const BOLD = "\x1b[1m";
const BOLD_INVERSE = "\x1b[1;7m";

/**
 * Widget-level state: a status kind, refined by the child's `@pi-child-phase`
 * pane option ("asking", "approval" of its own launch, "reported", "ready" to close, "interrupted", "failed") or a merged worktree.
 * `unmerged`: a worktree child finished its order, but its branch isn't merged yet.
 * RX-1: a reported child splits by who acts next (orders.ts reportedStep): `reported` waits for its next step (nobody acts),
 * `leadReading` (the lead's run has its report), `nextQueued` (a message for it is on its way), `parked` (the lead sent it an info and
 * no order), `reportedLocal` (the user typed in its pane).
 */
type WidgetState = StatusSnapshot["kind"] | "working" | "idle" | "asking" | "approval" | "reported" | "leadReading" | "nextQueued" | "parked" | "reportedLocal" | "ready" | "unmerged" | "interrupted" | "failed";
const WIDGET_STATE_ORDER: WidgetState[] = ["active", "working", "asking", "approval", "reported", "leadReading", "nextQueued", "parked", "reportedLocal", "waiting", "idle", "starting", "interrupted", "stalled", "failed", "unmerged", "ready"];
/** Palette phase of each widget state; the child card and tmux border use the same phases. */
export const WIDGET_PHASE: Record<WidgetState, StatePhase> = {
  active: "working", working: "working", asking: "question", approval: "approval", reported: "reported", leadReading: "reported", nextQueued: "reported", parked: "reported", reportedLocal: "reported",
  waiting: "ready", idle: "ready", starting: "ready", interrupted: "interrupted", stalled: "failed", failed: "failed", ready: "done", unmerged: "done",
};
/** The reported steps with a swatch of their own (glyph, colour, word); `reportedLocal` keeps the reported one. */
const STEP_SWATCHES: Partial<Record<WidgetState, { glyph: string; emoji?: string; ansi: string; word: string }>> = { reported: REPORTED_PALETTE.waiting, leadReading: REPORTED_PALETTE.reading, nextQueued: REPORTED_PALETTE.queued, parked: REPORTED_PALETTE.parked };
/** Glyph and colour of a widget state: its reported step's, else its phase's. */
const stateSwatch = (state: WidgetState) => STEP_SWATCHES[state] ?? PALETTE[WIDGET_PHASE[state]];
const REPORTED_STATES = new Set<WidgetState>(["reported", "leadReading", "nextQueued", "parked", "reportedLocal"]);
/** The word a row shows for each widget state: its swatch's word; only stalled, starting and unmerged (done, not ready to close) have their own. */
export const WIDGET_STATE_NAMES = {
  ...Object.fromEntries(Object.keys(WIDGET_PHASE).map((state) => [state, (STEP_SWATCHES[state as WidgetState] ?? PALETTE[WIDGET_PHASE[state as WidgetState]]).word])),
  stalled: "stalled",
  starting: "starting",
  unmerged: "done",
} as Record<WidgetState, string>;
/** Rows that need the human: listed first when the widget overflows. */
const ATTENTION_STATES = new Set<WidgetState>(["asking", "approval", "reported", "stalled", "failed"]);
/** Rows that pulse; failed rows stay steady red. */
const PULSE_STATES = new Set<WidgetState>(["asking", "approval", "reported"]);
const ANIMATED_STATES = new Set<WidgetState>(["active", "working", ...PULSE_STATES]);
export const SLOW_WIDGET_TICK_MS = 1000;
/** Spinner frame derived from wall-clock time, so every render and test agrees. */
const spinnerFrame = (now: number) => SPINNER_FRAMES[Math.floor(now / SPINNER_INTERVAL_MS) % SPINNER_FRAMES.length];
const MAX_DETAILED_WIDGET_ROWS = 6;
/** The waddle: the duck and its steps; the name after it takes the padding, so the dot stays one space from the duck (rv-24). */
const DUCK_FRAMES = ["🦆", "🦆·", "🦆··"];
const DUCK_FRAME_MS = 400;
/** The panel's height, frame included: at most this many lines, and at most a third of the terminal. */
const MAX_PANEL_LINES = 10;

/**
 * `merged`: undefined outside a flock worktree; for a worktree child, whether its branch is merged (false until checked).
 * `step`: who acts next on a reported child (RX-1); none reads as waiting for its next step.
 */
export function widgetState(snapshot: StatusSnapshot, phase?: string, merged?: boolean, step?: ReportedStep): WidgetState {
  // Live attention first: a merged child that asks, waits for approval, reports or fails needs the user, not a close.
  if (phase === "question") return "asking";
  if (phase === "approval") return "approval";
  if (phase === "reported") return step === "reading" ? "leadReading" : step === "queued" ? "nextQueued" : step === "parked" ? "parked" : step === "local" ? "reportedLocal" : "reported";
  if (phase === "interrupted" || phase === "failed") return phase;
  // A done order closes cleanly only outside a worktree or once its branch is merged.
  if (phase === "done") return merged === false ? "unmerged" : "ready";
  // A merged worktree is only closable once the child has stopped working.
  if (merged && phase !== "working") return "ready";
  if (phase === "ready") return "idle";
  // A published `working` phase wins; the activity file only refines it (tool label) or flags a stall.
  if (phase === "working") return snapshot.kind === "active" || snapshot.kind === "stalled" ? snapshot.kind : "working";
  return snapshot.kind;
}

/** Status-column text for a row; phase-driven states override the activity label. */
export function widgetRowLabel(state: WidgetState, snapshot: StatusSnapshot, merged?: boolean): string {
  const word = WIDGET_STATE_NAMES[state];
  if (state === "ready") return ` ${word}${merged ? " · merged" : ""} `;
  if (state === "unmerged") return ` ${word} · not merged `;
  if (REPORTED_STATES.has(state) || state === "approval" || state === "interrupted" || state === "failed" || state === "working" || state === "idle") return ` ${word} `;
  if (state === "asking") return ` ${word}${snapshot.waitingDurationText ? ` ${snapshot.waitingDurationText}` : ""} `;
  return formatWidgetRightLabel(snapshot);
}

/** Display order: ready-to-close rows sink below the rest; when overflowing, attention rows lead. */
export function sortWidgetRows<T extends { state: WidgetState }>(rows: T[], overflow: boolean): T[] {
  const rank = (state: WidgetState) => state === "ready" ? 2 : overflow && ATTENTION_STATES.has(state) ? 0 : 1;
  return [...rows].sort((a, b) => rank(a.state) - rank(b.state));
}

/** Header/summary text, e.g. "2 working · 1 idle"; states sharing a word count together; `after` resumes the surrounding colour when counts are painted. */
export function formatStateCounts(states: WidgetState[], short?: { now: number }, paintAfter?: string): string {
  const words = [...new Set(WIDGET_STATE_ORDER.map((state) => WIDGET_STATE_NAMES[state]))];
  return words
    .map((word) => [WIDGET_STATE_ORDER.find((state) => WIDGET_STATE_NAMES[state] === word)!, states.filter((s) => WIDGET_STATE_NAMES[s] === word).length] as const)
    .filter(([, n]) => n > 0)
    .map(([state, n]) => {
      // QO-2: a working count reads `1🦆`: the duck waddles while a child works.
      const text = short ? `${n}${glyphsOn() && WIDGET_PHASE[state] === "working" ? QUACK.duck : widgetGlyph(state, short.now)}` : `${n} ${WIDGET_STATE_NAMES[state]}`;
      return paintAfter === undefined ? text : `${stateSwatch(state).ansi}${text}${paintAfter}`;
    })
    .join(short ? " " : " · ");
}

/** Fast tick only while some row animates; slow tick otherwise (and always under reduced motion); none without children. */
export function widgetTickMs(states: WidgetState[], still = reducedMotion()): number | null {
  if (states.length === 0) return null;
  return !still && states.some((state) => ANIMATED_STATES.has(state)) ? SPINNER_INTERVAL_MS : SLOW_WIDGET_TICK_MS;
}

/** Paint text in a widget state's colour; attention states alternate with bold-inverse every PULSE_INTERVAL_MS. */
function paintState(state: WidgetState, text: string, now: number, still = reducedMotion()): string {
  const pulse = PULSE_STATES.has(state) && !still && Math.floor(now / PULSE_INTERVAL_MS) % 2 === 1 ? BOLD_INVERSE : "";
  return `${pulse}${stateSwatch(state).ansi}${text}${RST}`;
}

/** Map a widget state to a colored single-char icon; animated states derive their frame from `now`. */
export function widgetIcon(state: WidgetState, now = Date.now(), still = reducedMotion()): string {
  return paintState(state, widgetGlyph(state, now, still), now, still);
}

/** Launching (grey like idle, but visibly not settled yet) and, with emoji on, stalled have a glyph of their own. */
const OWN_GLYPHS: Partial<Record<WidgetState, { glyph: string; emoji: string }>> = { starting: { glyph: "◌", emoji: "🥚" }, stalled: { glyph: PALETTE.failed.glyph, emoji: "🧊" } };

/** Plain row glyph (QO-2: 2 columns with emoji on); also used for the abbreviated header counts and the legend. */
export function widgetGlyph(state: WidgetState, now: number, still = reducedMotion()): string {
  const phase = WIDGET_PHASE[state];
  if (phase === "working" && !still) return slot(spinnerFrame(now));
  return glyphOf(OWN_GLYPHS[state] ?? stateSwatch(state));
}

/**
 * `/flock` → Legend: every state's glyph, colour and meaning, plus identity and reminder marks. QO-2: with emoji on the
 * key has them at any width its key column fits (a scrolled body: a reflow costs nothing), else the whole key is plain.
 */
export function legendLines(width = Infinity): string[] {
  const key = width < LEGEND_EMOJI_WIDTH ? plainGlyphs(legendKey) : legendKey();
  // QO-1: what the other emoji mean. A line too wide for the tab is left out.
  return [...key, ...(emojiOn() ? ["", ...[
    `${BOLD}Quack Ops${RST}  decoration only (, → emoji)`,
    `${QUACK.duck} waddles: a child works   ${QUACK.hatched} launched`,
    `${widgetGlyph("stalled", 0, true)} stalled   ${widgetGlyph("starting", 0, true)} launching   ${reviewGlyph({ phase: "skipped", text: REVIEW_CAP_TEXT })} review cap`,
    `${QUACK.nest} worktree   ${QUACK.feather} closed`,
    `${QUACK.goal} goal active   ${QUACK.quiet} goal paused   ${QUACK.trophy} goal done, all checks`,
    `${QUACK.unread} unread   ${QUACK.inboxZero} all seen`,
    `${QUACK.dns} DNS error   ${QUACK.coffee} timeout`,
  ].filter((line) => visibleWidth(line) <= width)] : [])];
}

/** The legend's key: a glyph, a word and a meaning per line. QO-2: with emoji on every key is a column wider, glyph-less ones too. */
function legendKey(): string[] {
  const pad = glyphsOn() ? " " : "";
  return [
    ...(Object.keys(PALETTE) as StatePhase[]).map((phase) => `${paint(phase, `${glyphOf(PALETTE[phase])} ${PALETTE[phase].word.padEnd(15)}`)} ${PALETTE[phase].meaning}`),
    "",
    `${BOLD}Reported${RST}  who acts next once a child reported`,
    ...(["waiting", "reading", "queued", "parked"] as const).map((step) => `${REPORTED_PALETTE[step].ansi}${glyphOf(REPORTED_PALETTE[step])} ${REPORTED_PALETTE[step].word.padEnd(21)}${RST} ${REPORTED_PALETTE[step].meaning}`),
    `${paint("reported", `${glyphOf(PALETTE.reported)} ${PALETTE.reported.word.padEnd(21)}`)} you typed a turn in its pane since; it is yours`,
    `${paint("reported", "  · no status line")}${pad}     its report has no readable Status: line`,
    "",
    `${paneBadge("%1")?.ansi ?? ""}${BOLD}◆1 name${RST}  badge colour = which child (identity), not its state`,
    `${ICON_DIM}1›${RST}${pad}               Alt+1…9 in the lead focuses that child's pane`,
    `⏰${pad}                a reminder went out: unanswered question or idle order`,
    `${paint("working", "order 7")}${pad}           the open order, in the row's state colour`,
    `${paint("done", `${glyphOf(PALETTE.done)} ${WIDGET_STATE_NAMES.unmerged} · not merged`)}  a worktree child finished its order; merge its branch before you close it`,
    "",
    `${BOLD}Reviews${RST}  a reviewer agent checking a child's work; the chip follows the child's state`,
    ...(Object.keys(REVIEW_PALETTE) as ReviewPhase[]).map((phase) => `${paintReview(phase, `${glyphOf(REVIEW_PALETTE[phase])} ${REVIEW_PALETTE[phase].word.padEnd(15)}`)} ${REVIEW_PALETTE[phase].meaning}`),
    `${paintReview("reviewing", "   ↳ rv-2")}${pad}          the running reviewer, nested under the child it reviews`,
    `review ${paintReviewMode("off")}|${paintReviewMode("ask")}|${paintReviewMode("auto")}|${paintReviewMode("always")}  the gate: nobody, you, the lead, or always (v, Ctrl+Alt+R)`,
  ];
}

function formatWidgetRightLabel(snapshot: StatusSnapshot): string {
  if (snapshot.kind === "starting") return ` ${WIDGET_STATE_NAMES.starting}… `;
  if (snapshot.kind === "active") {
    const label = snapshot.activityLabel ?? snapshot.activeScope;
    const duration = snapshot.activeDurationText ? ` ${snapshot.activeDurationText}` : "";
    return label ? ` ${WIDGET_STATE_NAMES.active} · ${label}${duration} ` : ` ${WIDGET_STATE_NAMES.active} `;
  }
  if (snapshot.kind === "waiting") {
    const duration = snapshot.waitingDurationText ? ` ${snapshot.waitingDurationText}` : "";
    const detail = snapshot.statusLabel ? ` · ${snapshot.statusLabel}` : "";
    return ` ${WIDGET_STATE_NAMES.waiting}${duration}${detail} `;
  }

  const detail = snapshot.statusLabel ? ` · ${snapshot.statusLabel}` : "";
  const duration = snapshot.snapshotProblemText ? ` ${snapshot.snapshotProblemText}` : "";
  return ` ${WIDGET_STATE_NAMES.stalled}${detail}${duration} `;
}

// ── Widget management ──

/** Timer for the next widget tick (fast while animating, slow otherwise). */
let widgetInterval: ReturnType<typeof setTimeout> | null = null;
/** TUI handle from the widget factory, for cheap animation-only re-renders. */
let widgetTui: { requestRender(): void } | null = null;
let lastWidgetUpdate = 0;

function formatElapsedMMSS(startTime: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - startTime) / 1000));
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

const RST = "\x1b[0m";

// ── Flock panel (lead) ──

/** Widget key of the lead's single flock surface. */
const FLOCK_PANEL = "flock-panel";
const PANEL_HINT = "/fl to open the dashboard";
/** Narrowest snippet worth showing inline after a row's identity. */
const MIN_INLINE_SNIPPET = 16;
/** What the panel and dashboard need beyond the children: goal, the lead's latest recap and the three switches. */
type PanelState = { goal?: Goal; recap?: { text: string; timestamp: string }; flockOn: boolean; autoSpawn: boolean; autoClose?: boolean; reviewMode?: string; reviewRounds?: number; leadEdits?: string; telegram?: TelegramSwitch };
const GOAL_PHASE: Record<Goal["status"], StatePhase> = { active: "working", paused: "interrupted", complete: "done" };

/** `● autospawn | ○ autoclose | ● telegram | review ask`; flock mode's dot sits in the name (`🦆 ● flock`). */
const panelSwitches = (panel: PanelState) =>
  `${switchDot(panel.autoSpawn)} autospawn | ${switchDot(!!panel.autoClose)} autoclose${telegramSwitch(panel.telegram)} | review ${reviewSwitch(panel.reviewMode, panel.reviewRounds)}`;
/**
 * Bold `🦆 ● flock`: the duck, flock mode's dot, the name; the same with emoji on (QO-3). `pad`: what the
 * waddle's frame leaves over, after the name, so the title keeps its width between frames.
 */
const flockName = ([duck, pad]: readonly [string, string], on: boolean) => `${BOLD}${duck}${RST} ${switchDot(on)} ${BOLD}flock${RST}${pad}`;

/** The duck waddles while a child works; still otherwise and under reduced motion. */
function panelDuck(states: WidgetState[], now: number, still = reducedMotion()): readonly [string, string] {
  const working = !still && states.some((state) => WIDGET_PHASE[state] === "working");
  const frame = Math.floor(now / DUCK_FRAME_MS) % DUCK_FRAMES.length;
  return working ? [DUCK_FRAMES[frame], " ".repeat(DUCK_FRAMES.length - 1 - frame)] : ["🦆", ""];
}

/** Header title: duck, flock mode's dot and name, the goal badge (HL-2: its status, never the objective), the state counts (glyph counts when `short`) and DX-3's `• N unread` (`•N` when `short`). */
function panelTitle(states: WidgetState[], now: number, panel: PanelState, opts: { short?: boolean; badge?: boolean; name?: boolean; unread?: boolean } = {}): string {
  const counts = states.length ? formatStateCounts(states, opts.short ? { now } : undefined, RST) : flair(QUIPS.quietPond, "no children");
  const badge = panel.goal && opts.badge !== false ? paint(GOAL_PHASE[panel.goal.status], goalBadgeLabel(panel.goal)) : "";
  const unread = opts.unread !== false ? unreadChildren().length : 0;
  return [opts.name !== false ? flockName(panelDuck(states, now), panel.flockOn) : "", badge, counts, unread ? `${BOLD}${opts.short ? `•${unread}` : `${flair(QUACK.unread, "•")} ${unread} unread`}${RST}` : ""].filter(Boolean).join(" · ");
}

/** Top border; when the title doesn't fit, drop the name, then abbreviate counts and unread to glyphs, then drop the goal badge, then `•N`, then truncate; the switches stay. */
export function panelHeader(states: WidgetState[], width: number, now: number, panel: PanelState): string {
  const steps = [{}, { name: false }, { short: true }, { short: true, badge: false }, { short: true, badge: false, name: false }, { short: true, badge: false, name: false, unread: false }];
  const edge = (opts: (typeof steps)[number]) => ({ left: panelTitle(states, now, panel, opts), right: panelSwitches(panel) });
  // QO-1/QO-2: emoji go before anything else does: each step with them, then the same step plain; the line is all one or the other.
  const edges = steps.flatMap((opts) => (emojiOn() ? [edge(opts), plainly(() => edge(opts))] : [edge(opts)]));
  const { left, right } = edges.find((e) => visibleWidth(e.left) + visibleWidth(e.right) + 4 <= width - 2) ?? edges.at(-1)!;
  return frameEdge(left, right, width, "╭╮");
}

/** Bold badge-coloured `◆5 api`; the same identity in every surface. */
function childIdentity(agent: Pick<RunningSubagent, "surface" | "name">): string {
  const badge = paneBadge(agent.surface);
  return `${BOLD}${badge ? `${badge.ansi}${badge.label} ` : ""}${agent.name}${RST}`;
}

/** Unanswered questions (`question 2`), with `→ YOU` when any of them is for the user. */
function questionTag(agent: Pick<RunningSubagent, "questions">): string {
  const questions = [...(agent.questions ?? [])];
  if (!questions.length) return "";
  return `${questions.map(([id]) => humanIds(id)).join(", ")}${questions.some(([, q]) => q.audience === "user") ? " → YOU" : ""}`;
}

/** Status text of a child: the state, its running tool or wait time, and open question ids. */
function childStatusLabel(agent: RunningSubagent, state: WidgetState, snapshot: StatusSnapshot, now: number): string {
  // A tool quiet for minutes may be hung or just slow: say how long, and that `p` shows its screen. Never failed.
  const silent = state === "active" && statusConfig.enabled ? silentToolMs(agent.statusState, now) : null;
  if (silent != null) return `${widgetRowLabel(state, { ...snapshot, activeDurationText: `${formatElapsedDuration(silent)} silent` }).trimEnd()} · /flock → p `;
  // A running tool shows its own elapsed time rather than the whole active phase.
  const toolSince = snapshot.kind === "active" && agent.activity?.toolActive ? agent.activity.toolStartedAt : undefined;
  const label = statusConfig.enabled || state === "ready" || state === "unmerged" || REPORTED_STATES.has(state) || state === "asking" || state === "approval"
    ? widgetRowLabel(state, toolSince ? { ...snapshot, activeDurationText: formatElapsedDuration(now - toolSince) } : snapshot, agent.merged)
    : " starting… ";
  if (REPORTED_STATES.has(state) && agent.lastReport?.status === "unknown") return `${label.trimEnd()} · no status line `;
  const questions = state === "asking" ? questionTag(agent) : "";
  return questions ? `${label.trimEnd()} · ${questions} ` : label;
}

/** `◆ review?`, `✗ BLOCK 1·P0` in its review swatch: what a subject row carries after its state. */
export const reviewChip = (review: ReviewState) => paintReview(review.phase, `${reviewGlyph(review)} ${review.text}`);

/** A held decision always needs the user; a BLOCK needs a fix order until one was sent. */
function reviewAttention(agent: RunningSubagent, review: ReviewState | undefined): Attention | undefined {
  if (review?.phase === "decision") return "decision";
  if (review?.phase !== "block") return;
  const { accepted, queued } = openOrders(agent);
  return accepted.length || queued.length ? undefined : "block";
}

/** The row's attention: the more urgent of its state's and its review's. */
function rowAttention(agent: RunningSubagent, state: WidgetState, review: ReviewState | undefined): Attention | undefined {
  const questions = rowQuestions(agent);
  const options = [ROW_ATTENTION[state], reviewAttention(agent, review)].filter((item): item is Attention => !!item);
  return options.reduce<Attention | undefined>((best, item) => (!best || urgency({ attention: item, questions }) > urgency({ attention: best, questions }) ? item : best), undefined);
}

/** The next step a row state asks of the user. */
const ROW_ATTENTION: Partial<Record<WidgetState, Attention>> = { asking: "question", approval: "approval", reported: "reported", stalled: "failed", failed: "failed", ready: "done" };

const rowQuestions = (agent: Pick<RunningSubagent, "questions">) => [...(agent.questions ?? [])].map(([id, q]) => ({ id, ...q }));

/** `reported partial on order 3`, `reported on order 3 · no status line`; plain `reported` when the report is unknown (a lead reload). */
function reportHead(report: RunningSubagent["lastReport"]): string {
  if (!report) return "reported";
  const on = report.re ? ` on ${humanIds(report.re)}` : "";
  return report.status === "unknown" ? `reported${on} · no status line` : `reported ${report.status}${on}`;
}
/** RX-1: WAITING_ACTIONS, short for the panel. */
const WAITING_KEYS = "m order · c close · f pane · n ask lead";
/** RX-1: `↳ parked by lead: "<first line of the info>"`, the info cut to `room`. */
const parkedLine = (info: string | undefined, room: number) => {
  // QO-1: the nap only while the info still fits beside it.
  const nap = emojiOn() && (!info || visibleWidth(info) <= room - 3);
  return `↳ ${nap ? prefixed(QUACK.nap, "parked by lead") : "parked by lead"}${info ? `: "${truncateToWidth(info, Math.max(8, room - (nap ? 3 : 0)), "…")}"` : ""}`;
};
const PARKED_KEYS = "m order · c close";

/** Second row line: what the child wants and where the user acts on it. */
function rowGuide(agent: RunningSubagent, state: WidgetState, width: number): string | undefined {
  if (state === "reported") {
    // Cut the report's gist first, then the keys.
    const head = `   ↳ ✋ ${reportHead(agent.lastReport)}, the lead didn't reply`;
    const tail = ` · /fl → ${WAITING_KEYS}`;
    const gist = agent.lastReport && reportGist(agent.lastReport.text);
    const room = width - 2 - visibleWidth(head) - visibleWidth(tail) - 5;
    const text = gist && room >= 12 ? `: "${truncateToWidth(oneLine(gist), room, "…")}"` : "";
    return paint("reported", `${head}${text}${tail} `);
  }
  // A failed report's text (a model error) under the failed row, only while no later order is open: a failure on an
  // order whose report hasn't arrived (or on none) gets the generic hint, never an older order's error.
  if (state === "failed") {
    const report = agent.lastReport;
    const open = openOrders(agent).accepted.at(-1);
    if (report?.status !== "failed" || !report.re || (open && open !== report.re)) return paint("failed", "   ↳ ✗ failed · /fl → p peek ");
    const head = `   ↳ ✗ ${reportHead(report)}`;
    const tail = " · /fl → p peek";
    const gist = reportGist(report.text);
    const room = width - 2 - visibleWidth(head) - visibleWidth(tail) - 5;
    const text = gist && room >= 12 ? `: "${truncateToWidth(oneLine(gist), room, "…")}"` : "";
    return paint("failed", `${head}${text}${tail} `);
  }
  if (state === "parked") {
    const tail = ` · /flock → ${PARKED_KEYS}`;
    return paint("ready", `   ${parkedLine(agent.reply?.text, width - 2 - 26 - visibleWidth(tail) - 3)}${tail} `);
  }
  if (state === "approval") return paint("approval", "   ↳ asks YOU to approve a launch in its pane · /fl → f to approve there ");
  const q = state === "asking" ? firstQuestion(rowQuestions(agent)) : undefined;
  if (!q) return;
  const head = `   ↳ ${q.inPane ? "asks YOU in its pane" : q.audience === "user" ? "asks YOU" : "asks the lead"}`;
  const tail = q.inPane ? " · /fl → f to answer there" : q.audience === "user" ? " · /flock → a to answer" : "";
  // Cut the question, not the instruction after it.
  const room = Math.max(8, width - 2 - visibleWidth(head) - visibleWidth(tail) - 5);
  const text = q.question ? `: "${truncateToWidth(oneLine(q.question), room, "…")}"` : "";
  return paint("question", `${head}${text}${tail} `);
}

/** Bottom hint: the single most urgent next step, bold in its state colour, else the generic hint. */
function panelHint(rows: Array<{ agent: RunningSubagent; state: WidgetState; attention?: Attention; review?: ReviewState }>): string {
  const urgent = mostUrgent(rows.map((row) => ({ ...row, questions: rowQuestions(row.agent) })));
  if (!urgent?.attention) return `${ICON_DIM}${PANEL_HINT}${RST}`;
  const { name, lastReport } = urgent.agent;
  const text = {
    decision: `${name} waits for your review decision · /fl then f`,
    block: `${name} review ${urgent.review?.text ?? "BLOCK"} · send the findings: /flock then m`,
    question: `${name} needs your answer · /fl then ${firstQuestion(rowQuestions(urgent.agent))?.inPane ? "f" : "a"}`,
    approval: `${name} waits for your approval · /fl then f`,
    reported: `${name} ${reportHead(lastReport)} — the lead didn't reply · /fl: ${WAITING_KEYS}`,
    failed: `${name} ${urgent.state === "stalled" ? "is stalled" : "failed"} · /flock then p`,
    done: `${name} is ${flair(QUIPS.flySouth, PALETTE.done.word)} · /flock then c${flair(" to close")}`,
  }[urgent.attention];
  const swatch = attentionSwatch(urgent.attention);
  const glyph = urgent.attention === "reported" ? "✋" : urgent.attention === "failed" && urgent.state === "stalled" ? widgetGlyph("stalled", 0, true) : glyphOf(swatch);
  return `${BOLD}${swatch.ansi}${glyph} ${text}${RST}`;
}

/** A worktree child's merge state (false until checked); undefined for a child outside a flock worktree. */
const worktreeMerged = (agent: Pick<RunningSubagent, "cwd" | "sourceCwd" | "merged">) =>
  agent.merged ?? (agent.cwd && agent.sourceCwd && agent.cwd !== agent.sourceCwd ? false : undefined);

/** A child's widget state from its activity, its published phase, its worktree and, when reported, who acts next. */
function agentState(agent: RunningSubagent, snapshot: StatusSnapshot, phase: string | undefined): WidgetState {
  return widgetState(snapshot, phase, worktreeMerged(agent), phase === "reported" ? reportedStep(agent) : undefined);
}

/**
 * One row per child, shared by the panel, the dashboard and `/flock progress`: state, status label, review, attention and
 * every open order. `reviewing`: the review a gate reviewer runs (review.ts reviewerOf).
 */
export function childRows(agents: RunningSubagent[], phases: Map<string, string>, now: number) {
  return agents.map((agent) => {
    const snapshot = classifyStatus(agent.statusState, now);
    const state = agentState(agent, snapshot, phases.get(agent.surface));
    const reviewing = reviewerOf(agent);
    const review = reviewing ? undefined : reviewState(agent);
    return { agent, snapshot, state, label: childStatusLabel(agent, state, snapshot, now), orders: openOrders(agent), review, attention: rowAttention(agent, state, review), reviewing };
  });
}

/** Alt+1…9 focus the lead's first nine children (item 15). */
export const FOCUS_KEYS = 9;

/**
 * Item 15: the lead's child rows in panel order (ready rows last), reviewers of live children nested. The dashboard
 * lists them in this order, and `key` (1…9, lead only) is the Alt+N that focuses the row's pane; an overflowing panel
 * reorders and hides rows but keeps their numbers. RN-1: a reviewer left at the top (its subject is not live) never
 * takes a number.
 */
export function orderedChildRows(agents: RunningSubagent[], phases: Map<string, string>, now: number) {
  const { rows, nested } = nestReviewers(childRows(agents, phases, now));
  const keyed = !process.env.PI_SUBAGENT_SESSION;
  let n = 0;
  return { rows: sortWidgetRows(rows, false).map((row) => ({ ...row, key: keyed && !row.reviewing && n < FOCUS_KEYS ? ++n : undefined })), nested };
}

/** Rows without the reviewers of live children; those come back by subject name, nested under its row. */
export function nestReviewers<T extends { agent: RunningSubagent; reviewing?: { child: string } }>(rows: T[]): { rows: T[]; nested: Map<string, T[]> } {
  const names = new Set(rows.map((row) => row.agent.name));
  const nested = new Map<string, T[]>();
  const top = rows.filter((row) => {
    const subject = row.reviewing?.child;
    if (!subject || subject === row.agent.name || !names.has(subject)) return true;
    nested.set(subject, [...(nested.get(subject) ?? []), row]);
    return false;
  });
  return { rows: top, nested };
}

/**
 * `   ↳ rv-2 reviewing 41s · gpt-5` under its subject's row, in the reviewing colour; a stalled or failed reviewer says so.
 * RN-1 `top`: a reviewer whose subject has no row here: ` ⠋ rv-2 of api reviewing 41s · gpt-5` on its own row.
 */
function reviewerLine(row: PanelRow, width: number, now: number, top = false): string {
  return frameRow(reviewerText(row, now, top), "", width);
}
function reviewerText({ agent, state, reviewing }: PanelRow, now: number, top = false): string {
  const glyph = WIDGET_PHASE[state] === "working" ? widgetGlyph(state, now) : glyphOf(REVIEW_PALETTE.reviewing);
  const trouble = WIDGET_PHASE[state] === "working" ? "" : ` · ${WIDGET_STATE_NAMES[state]}`;
  const record = reviewRecord(agent.registryDir, reviewing!.id);
  const model = modelText(record && reviewModel(agent.registryDir, record), true);
  // rv-24: with emoji glyphs a reviewer's glyph takes the child rows' glyph column (after `1› `), nested or not.
  const gutter = glyphsOn() ? focusKeyTag(undefined) : "";
  const head = top ? ` ${gutter}${glyph} ${reviewing!.id} of ${reviewing!.child}` : `${gutter ? "  " : "   "}↳ ${glyph} ${reviewing!.id}`;
  return paintReview("reviewing", `${head} reviewing ${formatElapsedDuration(Math.max(0, now - agent.startTime))} · ${model}${trouble} `);
}

/** Panel line budget for a terminal `rows` tall (10 when unknown); never under 4: header, goal, one line, bottom. */
export function panelLineBudget(rows?: number): number {
  return Math.max(4, Math.min(MAX_PANEL_LINES, rows ? Math.floor(rows / 3) : MAX_PANEL_LINES));
}

type PanelRow = ReturnType<typeof childRows>[number] & { key?: number };
const rowUrgency = ({ agent, attention }: PanelRow) => urgency({ attention, questions: rowQuestions(agent) });

/**
 * A child's panel lines. `detailed`: its latest text inline or on its own line, and its guide;
 * `full`: the guide for a question or approval only; `guide`: one line plus its guide; `line`: one line.
 */
function panelRowLines(row: PanelRow, width: number, now: number, mode: "detailed" | "full" | "guide" | "line", reviewers: PanelRow[] = []): string[] {
  // RN-1: a reviewer whose subject isn't live: one labelled line, whatever the mode.
  if (row.reviewing) return [reviewerLine(row, width, now, true)];
  const lines = rowLines(row, width, now, mode);
  // The running reviewer of this child, only where the budget counted it (detailed, full); over budget the row's chip says it.
  return mode === "line" || mode === "guide" ? lines : [...lines, ...reviewers.map((reviewer) => reviewerLine(reviewer, width, now))];
}

/** A child row's one line: its glyph, time, identity and orders on the left, its state and review on the right. */
function rowParts({ agent, state, label, review, key }: PanelRow, now: number): { left: string; right: string } {
  const elapsed = formatElapsedMMSS(agent.startTime, now);
  // The checkout lives on the child's own card; the row stays one line.
  // The intent (only persistent children have one), else the profile name unless it's the default `repo`.
  const tag = agent.intent || (agent.agent !== "repo" ? agent.agent : undefined);
  const agentTag = tag ? ` (${tag})` : "";
  const orders = humanIds(openOrdersLabel(agent));
  const reminded = hasActiveReminder(agent.reminders) ? " ⏰" : "";
  const left = ` ${focusKeyTag(key)}${widgetIcon(state, now)} ${elapsed}  ${childIdentity(agent)}${reminded}${orders ? ` ${stateSwatch(state).ansi}${orders}${RST}` : ""}${agentTag} `;
  const stateText = paintState(state, state === "ready" ? `${label.trimEnd()} · /flock → c to close ` : label, now);
  const right = review ? `${stateText.replace(/ (\x1b\[0m)$/, "$1")} ${reviewChip(review)} ` : stateText;
  return { left, right };
}

function rowLines(row: PanelRow, width: number, now: number, mode: "detailed" | "full" | "guide" | "line"): string[] {
  const { agent, state } = row;
  const detailed = mode === "detailed";
  const { left, right } = rowParts(row, now);
  if (mode === "line") return [frameRow(left, right, width)];

  // A question or approval always gets its guide line; a report's only while rows have room for two lines.
  const guide = mode === "guide" || state === "asking" || state === "approval" || detailed ? fitted(() => rowGuide(agent, state, width), (line) => !line || visibleWidth(line) <= width - 2) : undefined;
  if (guide) return [frameRow(left, right, width), frameRow(guide, "", width)];
  if (mode === "guide") return [frameRow(left, right, width)];

  // Latest assistant text, unless a tool is running (the tool label says more): inline when it fits, else its own line.
  const text = detailed && !agent.activity?.toolActive ? agent.activity?.lastText : undefined;
  const snippet = text ? `${ICON_DIM}${text}${RST}` : "";
  if (snippet && width - 2 - visibleWidth(left) - visibleWidth(right) >= MIN_INLINE_SNIPPET) {
    return [frameRow(`${left}${ICON_DIM}↳ ${text}${RST} `, right, width)];
  }
  if (detailed && visibleWidth(left) + visibleWidth(right) > width - 2) {
    return [frameRow(left, "", width), frameRow(`   ↳${right}${snippet ? `${snippet} ` : ""}`, "", width)];
  }
  return [frameRow(left, right, width), ...(snippet ? [frameRow(`   ↳ ${snippet} `, "", width)] : [])];
}

/**
 * The lead's one flock surface: header with counts and switches, goal line, one row per child, dim hint.
 * `stats`: the bits of Pi's footer (footer.ts), right-aligned on the bottom edge or the one-line panel.
 */
export function renderFlockPanelLines(agents: RunningSubagent[], width: number, phases = live.childPhases, panel: PanelState = { flockOn: true, autoSpawn: false }, termRows?: number, stats: string[] = [], now = Date.now()): string[] {
  if (width <= 0) return [];
  if (!panel.flockOn) return [lineWithBits(`${ICON_DIM}🦆 ○ flock · /fl${RST}`, stats, width)];
  // `↳ recap · 3m: …` on one line; the age is worked out on every render.
  const recap = panel.recap && `↳ recap${recapAge(panel.recap.timestamp, now).replace(/^(.+) ago$/, " · $1")}: ${oneLine(panel.recap.text)}`;
  if (!agents.length && !panel.goal) {
    const text = fitted(() => `${flockName(["🦆", ""], true)} · ${flair(QUIPS.quietPond, "no children")} · ${panelSwitches(panel)} · ${ICON_DIM}/fl${RST}`, (rich) => fitsWithBits(rich, stats, width - 1));
    const line = lineWithBits(text, stats, width);
    // Unframed and dim, like the one-line panel it sits under.
    return recap ? [line, `${ICON_DIM}${truncateToWidth(recap, width, "…")}${RST}`] : [line];
  }
  // QO-2 (rv-24): the emoji glyphs only while the panel's layout is plain's (same lines, rows, order, snippets), on every render.
  return sameLayout(() => framedPanel(agents, width, phases, panel, now, recap, termRows, stats));
}

/**
 * TG-3: the pinned Telegram card's lines: the panel at `width` (a phone, 40 columns), plain text (no colour; emoji
 * glyphs when they're on, as on screen), then the goal's status and checks with the unread count. Still (rv-27): no
 * motion and the clock cut to the minute, so the text only changes when something does and the card isn't edited on
 * every tick.
 */
export function telegramCardLines(agents = [...runningSubagents.values()], phases = live.childPhases, panel = readPanelState(), width = 40, now = Math.floor(Date.now() / 60_000) * 60_000): string[] {
  // eslint-disable-next-line no-control-regex
  const plain = (line: string) => line.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  const lines = stillMotion(() => renderFlockPanelLines(agents, width, phases, panel, undefined, [], now)).map(plain);
  // The ticket is in the topic's name already.
  const goal = panel.goal ? `goal ${panel.goal.status} · ${goalChecks(panel.goal)}` : "no goal";
  return [...lines, plain(truncateToWidth(`${goal} · ${unreadChildren().length} unread`, width, "…"))];
}

/** The framed panel: header, goal, rows within the line budget, hint. */
function framedPanel(agents: RunningSubagent[], width: number, phases: Map<string, string>, panel: PanelState, now: number, recap: string | undefined, termRows: number | undefined, stats: string[]): string[] {
  const { rows: ordered, nested } = orderedChildRows(agents, phases, now);
  const lines: string[] = [panelHeader(ordered.map((row) => row.state), width, now, panel)];
  if (panel.goal) {
    const checks = `${ICON_DIM} · ${goalChecks(panel.goal)}${RST} `;
    const objective = ` ◎ ${panel.goal.objective.replace(/\s+/g, " ")}`;
    lines.push(frameRow(truncateToWidth(objective, Math.max(0, width - 2 - visibleWidth(checks)), "…") + checks, "", width));
  }

  // UX2-12: budget screen lines, not children. Rows first get their snippet and guide lines; over budget each row
  // gets one line, the most urgent keeps its guide, and the least urgent collapse into one summary line.
  // The recap row goes first when the budget is tight, before any child row loses a line.
  const detailed = ordered.length <= MAX_DETAILED_WIDGET_ROWS;
  const room = panelLineBudget(termRows) - lines.length - 1;
  const full = ordered.flatMap((row) => panelRowLines(row, width, now, detailed ? "detailed" : "full", nested.get(row.agent.name)));
  if (recap && full.length + 1 <= room) lines.push(frameRow(` ${ICON_DIM}${recap}${RST} `, "", width), ...full);
  else if (full.length <= room) lines.push(...full);
  else {
    const byUrgency = [...ordered].sort((a, b) => rowUrgency(b) - rowUrgency(a));
    const guided = byUrgency[0] && rowUrgency(byUrgency[0]) > 0 && rowGuide(byUrgency[0].agent, byUrgency[0].state, width) ? byUrgency[0] : undefined;
    // Everyone fits on one line each: the guide comes along only if there is a line left for it.
    let keep = ordered.length <= room ? ordered.length : room - 1;
    const withGuide = !!guided && (keep < ordered.length ? keep >= 2 : keep < room);
    if (withGuide && keep < ordered.length) keep--;
    const kept = new Set(byUrgency.slice(0, Math.max(0, keep)));
    for (const row of sortWidgetRows(ordered.filter((row) => kept.has(row)), true)) {
      lines.push(...panelRowLines(row, width, now, withGuide && row === guided ? "guide" : "line", nested.get(row.agent.name)));
    }
    const hidden = ordered.filter((row) => !kept.has(row));
    if (hidden.length) lines.push(frameRow(` +${hidden.length} more · ${formatStateCounts(hidden.map((row) => row.state), undefined, RST)} · ${ICON_DIM}/flock${RST} `, "", width));
  }

  lines.push(frameEdgeBits(fitted(() => panelHint(ordered), (hint) => fitsWithBits(hint, stats, width - 6)), stats, width, "╰╯"));
  return lines;
}

/** Dashboard data: the same rows, colours and labels as the panel, plus each child's details; `closed` children follow the live ones. */
export function dashboardView(agents = [...runningSubagents.values()], panel = panelState, phases = live.childPhases, closed: ClosedChild[] = []): DashboardView {
  const now = Date.now();
  const recapAt = panel.recap && recapAge(panel.recap.timestamp, now);
  const { rows } = orderedChildRows(agents, phases, now);
  const liveNames = new Set(agents.map((agent) => agent.name));
  const closedNames = new Set(closed.map((child) => child.name));
  const known = new Set([...liveNames, ...closedNames]);
  // RN-1: a closed gate reviewer is no row, its review is under its subject; one whose subject is unknown is labelled.
  // The name rule only for loadouts from before the gate stamped its reviewers (`review` missing, not null).
  const closedRows = closed.flatMap((child) => {
    const ref = reviewerOf(child, false);
    if (ref) return known.has(ref.child) ? [] : [{ child, ref }];
    return child.review === undefined && child.agent === "reviewer" && legacySubject(child.name, known) ? [] : [{ child, ref }];
  });
  return {
    ...(() => {
      const heads = () => ({
        // DX-7: the tabs go between the name and the rest of the title.
        name: flockName(panelDuck(rows.map((row) => row.state), now), panel.flockOn),
        title: panelTitle(rows.map((row) => row.state), now, panel, { name: false }),
        counts: rows.length ? formatStateCounts(rows.map((row) => row.state), undefined, RST) : flair(QUIPS.quietPond, "no children"),
      });
      // QO-1/QO-2: the plain name, title and counts, for where the emoji don't fit.
      return { ...heads(), ...(emojiOn() ? { plain: plainly(heads) } : {}) };
    })(),
    legend: legendLines,
    goal: panel.goal,
    recap: panel.recap && `${recapAt ? `${recapAt} · ` : ""}${panel.recap.text}`,
    leadEdits: panel.leadEdits,
    configError: branchPatternProblem(statusConfig),
    flockOn: panel.flockOn,
    autoSpawn: panel.autoSpawn,
    autoClose: !!panel.autoClose,
    ...(panel.telegram ? { telegram: panel.telegram } : {}),
    reviewMode: panel.reviewMode ?? "off",
    // DT-1: the dashboard builds a child's timeline when its selection or this stamp changes.
    timeline: (name) => childTimeline(name, closed),
    stamp: live.ctx?.sessionManager.getLeafId?.() ?? undefined,
    events: flockEvents,
    eventsSince: eventsStartedAt(),
    seen: lastSeen,
    markSeen: (child) => markSeen(child),
    unread: unreadChildren().length,
    markAllSeen: () => markAllSeen(),
    reviewRounds: panel.reviewRounds,
    // A live reviewer of a closed child is listed under that child's row (its reviews).
    children: [...rows.filter((row) => !(row.reviewing && closedNames.has(row.reviewing.child))).map(({ agent, state, label, review, attention, key, reviewing, orders: { accepted, queued } }) => {
      const report = agent.lastReport;
      const badge = report && (REPORT_BADGES[report.status] ?? REPORT_BADGES.unknown);
      return {
        name: agent.name,
        key,
        glyph: widgetIcon(state, now),
        identity: reviewing ? paintReview("reviewing", `${reviewing.id} of ${reviewing.child}`) : childIdentity(agent),
        status: `${paintState(state, label.trim(), now)}${review ? ` ${reviewChip(review)}` : ""}`,
        cwd: agent.cwd,
        branch: agent.branch,
        merged: agent.merged,
        intent: agent.intent,
        agent: agent.agent,
        // The child runs the latest accepted order; earlier ones stay listed, but only it and the queued ones can be cancelled.
        order: accepted.at(-1),
        accepted,
        queued,
        orderTexts: Object.fromEntries([...accepted, ...queued].flatMap((id) => { const text = agent.orders?.get(id)?.text; return text ? [[id, text]] : []; })),
        snippet: agent.activity?.lastText,
        goal: currentOrderGoal(agent),
        recap: agent.recapCursor?.recap && { text: agent.recapCursor.recap.text, age: recapAge(agent.recapCursor.recap.timestamp, now) },
        report: report && badge ? { re: report.re, chip: paint(badge.phase, `${badge.glyph} ${report.chip}`), text: report.text } : undefined,
        ...(review ? { reviewChip: reviewChip(review) } : {}),
        reviews: dashboardReviews(agent, liveNames, now),
        questions: rowQuestions(agent),
        reminded: hasActiveReminder(agent.reminders),
        attention,
        ...(state === "reported" ? { waiting: { head: reportHead(report), gist: report && reportGist(report.text) } } : {}),
        ...(state === "parked" ? { parked: parkedLine(agent.reply?.text, 200) } : {}),
        ...(REPORTED_STATES.has(state) && canAskLead(agent) ? { askLead: true } : {}),
        ...(hasUnread(agent.name) ? { unread: true } : {}),
      };
    }), ...closedRows.map(({ child, ref }) => {
      const { name, agent, cwd, intent, lastReport, checkoutRemoved } = child;
      const badge = lastReport && (REPORT_BADGES[lastReport.status] ?? REPORT_BADGES.unknown);
      const running = childReviews(child.registryDir, name).filter((record) => record.state === "starting" || record.state === "running").at(-1);
      return {
        name, closed: true, checkoutRemoved, glyph: slot("○"), identity: ref ? `${ref.id} of ${ref.child}` : name, status: "closed",
        ...(running ? { reviewChip: reviewChip(recordState(running)) } : {}),
        cwd, intent, agent, queued: [], questions: [], reminded: false, ...(hasUnread(name) ? { unread: true } : {}),
        report: lastReport && badge ? { re: lastReport.re, chip: paint(badge.phase, `${badge.glyph} ${lastReport.chip}`), text: "" } : undefined,
        reviews: dashboardReviews(child, liveNames, now),
      };
    })],
  };
}

/** RN-1: the subject among `known` of a legacy reviewer with no review record, by its name `review-<subject>[-N]`. */
export function legacySubject(name: string, known: ReadonlySet<string>): string | undefined {
  const base = name.match(/^review-(.+)$/)?.[1];
  const stem = base?.match(/^(.+)-\d+$/)?.[1];
  return base && known.has(base) ? base : stem && known.has(stem) ? stem : undefined;
}

/** `rv-2 r2 @abc1234 ✗ BLOCK 1·P0 2·P1 · gpt-5 · 3m`: each review of the child, oldest first; `running` names a live reviewer. */
export function dashboardReviews(agent: Pick<RunningSubagent, "name" | "registryDir">, live: ReadonlySet<string>, now: number): DashboardReview[] {
  return childReviews(agent.registryDir, agent.name).map((record) => {
    const state = recordState(record);
    const active = state.phase === "reviewing";
    const chip = paintReview(state.phase, `${reviewGlyph(state)} ${active ? REVIEW_PALETTE.reviewing.word : state.text}`);
    const since = active ? record.at : record.doneAt ?? record.at;
    const age = since ? ` ${ICON_DIM}· ${formatElapsedDuration(Math.max(0, now - since))}${RST}` : "";
    const model = reviewModel(agent.registryDir, record);
    return {
      id: record.id,
      line: `${record.id} r${record.round} @${record.sha.slice(0, 7)} ${chip} ${ICON_DIM}· ${modelText(model, true)}${RST}${age}`,
      ...(model ? { model } : {}),
      ...(active && record.reviewer && live.has(record.reviewer) ? { running: record.reviewer } : {}),
      findings: record.findings ?? [],
    };
  });
}

/** Panel state cached once per slow tick and on goal or mode changes; frames in between only re-render. */
let panelState: PanelState = { flockOn: false, autoSpawn: false };
let panelStateStampedAt = 0;
export const panelStateAt = () => panelStateStampedAt;
let readPanelState: () => PanelState = () => panelState;
export const setPanelStateReader = (read: () => PanelState) => { readPanelState = read; };

export function updateWidget() {
  const ctx = live.ctx;
  if (!ctx?.hasUI) return;
  // A2-19: rewrite a lead `● NEEDS YOU` mark whose last write failed.
  syncLeadAttention();

  if (runningSubagents.size === 0 && widgetInterval) widgetInterval = stopTimer(WIDGET_INTERVAL_KEY);
  // A child keeps its own card; it shows the panel only while it runs children of its own.
  if (process.env.PI_SUBAGENT_SESSION && runningSubagents.size === 0) {
    ctx.ui.setWidget(FLOCK_PANEL, undefined);
    widgetTui = null;
    return;
  }

  const panel = (panelState = readPanelState());
  panelStateStampedAt = Date.now();
  ctx.ui.setWidget(FLOCK_PANEL, (tui) => {
    widgetTui = tui;
    return {
      invalidate() {},
      render(width: number) {
        // A child running children of its own shows these on its card.
        const stats = process.env.PI_SUBAGENT_SESSION ? [] : footerBits(live.ctx, { branch: true });
        return renderFlockPanelLines([...runningSubagents.values()], width, live.childPhases, panel, tui?.terminal?.rows, stats);
      },
    };
  }, { placement: "aboveEditor" });
}

const MERGED_CHECK_INTERVAL_MS = 10_000;

/** Kick off best-effort, non-blocking merged checks for worktree children, at most every 10s each. */
function refreshMergedChecks(now: number) {
  for (const agent of runningSubagents.values()) {
    if (!agent.cwd || !agent.sourceCwd || agent.cwd === agent.sourceCwd) continue;
    if (now - (agent.mergedCheckedAt ?? 0) < MERGED_CHECK_INTERVAL_MS) continue;
    agent.mergedCheckedAt = now;
    void isWorktreeMerged(agent.cwd, agent.sourceCwd).then((merged) => { agent.merged = merged; });
  }
  for (const agent of runningSubagents.values()) {
    if (!agent.cwd || now - (agent.branchCheckedAt ?? 0) < MERGED_CHECK_INTERVAL_MS) continue;
    agent.branchCheckedAt = now;
    void runGit(agent.cwd, ["branch", "--show-current"]).then((out) => { agent.branch = out.trim() || undefined; }, () => {});
  }
}

/** Refresh each child's latest `ac-recap` from its session file, at most every 10s each, never during render. */
export function refreshRecaps(agents: Iterable<RunningSubagent>, now: number): Promise<unknown> {
  const reads: Promise<unknown>[] = [];
  for (const agent of agents) {
    if (now - (agent.recapCheckedAt ?? 0) < MERGED_CHECK_INTERVAL_MS) continue;
    agent.recapCheckedAt = now;
    reads.push(readRecapUpdate(agent.sessionFile, agent.recapCursor).then((cursor) => { agent.recapCursor = cursor; }, () => {}));
  }
  return Promise.all(reads);
}

/**
 * Autoclose: a persistent child is finished when its last report is done, its
 * phase is done (not working, asking or awaiting approval) and nothing is open
 * for it (orders, questions, inbox). An unmerged worktree doesn't keep it open;
 * the close note's left-behind lines name it. A2-32: the lead's run that took the
 * report must have ended, and nothing was sent to the child since (autoCloseWait). A review of its work must not be
 * pending or running, and a BLOCK verdict keeps it open (review.ts).
 */
export function isFinished(agent: RunningSubagent, phase: string | undefined): boolean {
  if (!agent.persistent || agent.lastReport?.status !== "done" || phase !== "done" || agent.autoCloseWait) return false;
  if (reviewHoldsClose(agent)) return false;
  if (agent.questions?.size) return false;
  const { accepted, queued } = openOrders(agent);
  if (accepted.length || queued.length) return false;
  return !inboxPending(agent.sessionFile);
}

/** Closes a child the way dashboard `c` does; set by index.ts. */
let closeChild: (agent: RunningSubagent) => void = () => {};
export const setAutoCloser = (close: (agent: RunningSubagent) => void) => { closeChild = close; };

/** With autoclose on, close each finished child once; runs on the slow widget tick. */
export function closeFinishedChildren(agents: Iterable<RunningSubagent> = runningSubagents.values(), phases = live.childPhases): void {
  if (!panelState.autoClose) return;
  for (const agent of agents) {
    if (agent.autoClosed || !isFinished(agent, phases.get(agent.surface))) continue;
    agent.autoClosed = true;
    closeChild(agent);
  }
}

/**
 * RX-1: a child that left `reported` after a non-done report, with nothing sent to it, ran a turn the user typed in its
 * pane (A2-25): it is local, the lead owes it no reply. Then mark each reported pane with who acts next, for its card.
 */
export function markReportedSteps(agents: Iterable<RunningSubagent> = runningSubagents.values(), phases = live.childPhases): void {
  for (const agent of agents) {
    const phase = phases.get(agent.surface);
    // shortcut: a typed turn shorter than one slow tick (1 s) goes unseen and the child reads waiting again; have the child note it if that shows up.
    // Whatever the lead is doing: a lead run reading the report doesn't hide the typed turn (rv-7). An info starts no
    // turn, so a turn after one is typed too; after an order, answer or cancel it is theirs.
    if (phase && phase !== "reported" && agent.lastReport && agent.lastReport.status !== "done") {
      const seq = childReportSeq(agent);
      const reply = agent.reply;
      if (!reply || reply.seq < seq || reply.kind === "info") recordReply(agent, "local", seq);
    }
    const step = phase === "reported" ? reportedStep(agent) : undefined;
    if (!agent.review && agent.surface) setChildStepMark(agent.surface, step, step === "parked" ? agent.reply?.text : undefined);
  }
}

/** RG-2: mark each child's pane with its review state, for its border and card (tmux.ts setChildReviewMark). */
export function publishReviewMarks(agents: Iterable<RunningSubagent> = runningSubagents.values()): void {
  for (const agent of agents) {
    if (agent.review || !agent.surface) continue;
    const state = reviewState(agent);
    setChildReviewMark(agent.surface, state && { phase: state.phase, text: state.text });
  }
}

export function childWidgetState(agent: RunningSubagent, now: number): WidgetState {
  return agentState(agent, classifyStatus(agent.statusState, now), live.childPhases.get(agent.surface));
}

function widgetTick() {
  const now = Date.now();
  // Full refresh (widget + progress card) once a second; animation frames only re-render.
  if (now - lastWidgetUpdate >= SLOW_WIDGET_TICK_MS) {
    lastWidgetUpdate = now;
    if (runningSubagents.size) {
      refreshChildPhases();
      refreshMergedChecks(now);
      publishReviewMarks();
      markReportedSteps();
      void refreshRecaps(runningSubagents.values(), now);
      closeFinishedChildren();
    }
    updateWidget();
  } else {
    // One render pass repaints the panel and an open dashboard overlay.
    widgetTui?.requestRender();
  }
  const states = [...runningSubagents.values()].map((agent) => childWidgetState(agent, now));
  const ms = widgetTickMs(states);
  widgetInterval = ms == null ? null : setTimeout(widgetTick, ms);
  widgetInterval?.unref?.(); // Pi's TUI keeps the process alive; a script or test that never stops the panel still exits.
  (globalThis as any)[WIDGET_INTERVAL_KEY] = widgetInterval;
}

export function startWidgetRefresh() {
  if (widgetInterval) return;
  lastWidgetUpdate = 0;
  widgetTick(); // immediate first render
}

export function stopWidgetRefresh(): void {
  widgetTui = null;
  if (widgetInterval) widgetInterval = stopTimer(WIDGET_INTERVAL_KEY);
}
