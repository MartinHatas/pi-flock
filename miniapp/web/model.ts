import type { SnapshotCost } from "../shared/cost.ts";
import { timeStart, type ChildGroup, type FeedKind, type TimeWindow } from "./filters.ts";
import { ASKED_KIND, NEVER_OFF, NOTIFY_KINDS, NOTIFY_MODES, type NotifyChange, type NotifyKind, type NotifyMode, type QuietHours } from "../shared/notify.ts";
import { ACTION_TEXT_MAX, CHILD_STATES, RECENT_MAX, type ActionStatus, type ConversationArtifact, type ConversationItem, type DiffArtifact, type ReportArtifact, type TimelineArtifact, type ChildState, type FeedItem, type NeedsYou, type NeedsYouAction, type GoalOp, type ChildActivity, type PaneArtifact, SETTING_VALUES, type SettingName, type PiInfo, type RemoteEntry, type RemoteResult, type RemoteSurface, type SessionSummary, type Snapshot, type SnapshotChild, type Tone } from "../shared/snapshot.ts";

/**
 * TG-7: the Mini App's view-model: what each view shows, from the relay's data, with no DOM (test/miniapp-web.test.ts).
 * app.ts renders it.
 */

/** M2: the bottom tabs. */
export type Tab = "needs" | "sessions" | "feed";
export const TABS: readonly Tab[] = ["needs", "sessions", "feed"];
/** A session screen's segments. */
export type Segment = "lead" | "children" | "goal" | "feed";
export type Route =
  | { view: "tabs"; tab: Tab; feedSession?: string }
  // rv-45 `auto`: opened, not chosen: the segment is decided once its snapshot is in (openingSegment).
  // MA-17: the Feed segment's kinds and window, the Children segment's states and unread.
  | { view: "session"; id: string; seg: Segment; feedChild?: string; auto?: true; feedKinds?: FeedKind[]; feedTime?: TimeWindow; childStates?: ChildGroup[]; childUnread?: true }
  | { view: "child"; id: string; child: string; seg?: ChildSegment }
  // M3: a report's diff, and a report.
  | { view: "diff"; id: string; child: string; commit: string }
  | { view: "report"; id: string; child: string; at: number }
  // MA-4: the app's settings (quick actions).
  | { view: "settings" }
  // MA-6: what was done remotely, the last 24 h.
  | { view: "remote" }
  // MA-8: the "New child" form: a launch request to that session's lead.
  | { view: "launch"; id: string }
  // MA-11: Peek: a child's pane, fetched on request.
  | { view: "peek"; id: string; child: string }
  // MA-16: the session's worktrees (pruned by its lead on request).
  | { view: "worktrees"; id: string };
/** M3: a child screen's segments. */
export type ChildSegment = "overview" | "timeline";

/**
 * wo-4: the sessions whose snapshots the screen shows, fetched eagerly (the rest when shown): those that need you (the
 * Needs tab, and its badge on every screen), the opened one, a card being focused; the Feed and Settings (Health)
 * every online one; Remote actions every one.
 */
export function sessionsToLoad(route: Route, rows: readonly SessionSummary[], focus?: string): string[] {
  const every = route.view === "remote";
  const online = route.view === "settings" || (route.view === "tabs" && route.tab === "feed");
  const ids = rows.filter((row) => every || row.needsYou > 0 || (online && row.online)).map((row) => row.sessionId);
  return [...new Set([...ids, ...(focus ? [focus] : []), ...("id" in route ? [route.id] : [])])];
}

/** `1:05`, `12:34`, `1:02:03`. */
export function formatElapsed(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const [h, m, s] = [Math.floor(total / 3600), Math.floor((total % 3600) / 60), total % 60];
  const pad = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** `just now`, `42 s ago`, `5 min ago`, `3 h ago`, `2 d ago`. */
export function ago(ms: number, now: number): string {
  const sec = Math.max(0, Math.round((now - ms) / 1000));
  if (sec < 5) return "just now";
  if (sec < 60) return `${sec} s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)} min ago`;
  if (sec < 86_400) return `${Math.floor(sec / 3600)} h ago`;
  return `${Math.floor(sec / 86_400)} d ago`;
}

/** `14:05` today, else `12-01 14:05`. */
export function clock(ms: number, now: number): string {
  const at = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  return new Date(now).toDateString() === at.toDateString() ? time : `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${time}`;
}

/** `wo-3` → `order 3`; `q-2` → `question 2`. */
export const humanId = (id: string) => id.replace(/^wo-(\d+)$/, "order $1").replace(/^q-(\d+)$/, "question $1");

export const stateOf = (state: string): { emoji: string; tone: Tone } => CHILD_STATES[state as ChildState] ?? { emoji: "•", tone: "ready" };

export type SessionCard = { id: string; title: string; online: boolean; needsYou: number; unread: number; cost?: string; updated: string; counts: Array<{ emoji: string; n: number; label: string }> };

/** Sessions that need you first, then online ones, then the newest. */
export function sessionCards(list: SessionSummary[], now: number): SessionCard[] {
  return [...list]
    .sort((a, b) => Number(b.needsYou > 0) - Number(a.needsYou > 0) || Number(b.online) - Number(a.online) || b.updatedAt - a.updatedAt)
    .map((row) => ({
      id: row.sessionId,
      title: row.title,
      online: row.online,
      needsYou: row.needsYou,
      // MA-13: the TUI's unread children (0 from a relay before it).
      unread: row.unread ?? 0,
      // MA-14: today's total (none from an older Pi or relay).
      ...(row.cost ? { cost: `${formatUsd(row.cost.today)} today` } : {}),
      updated: ago(row.updatedAt, now),
      counts: ([["🦆", row.counts.working, "working"], ["❓", row.counts.asking, "asking"], ["📨", row.counts.reported, "reported"], ["🏁", row.counts.done, "done"], ["🍳", row.counts.failed, "failed"]] as const)
        .filter(([, n]) => n > 0).map(([emoji, n, label]) => ({ emoji, n, label })),
    }));
}

export type ReviewChip = { id: string; text: string; tone: "ok" | "notes" | "block" | "running" | "failed" | "unknown"; model: string };
export function reviewChip(review: SnapshotChild["reviews"][number]): ReviewChip {
  const counts = [review.p0 ? `${review.p0} P0` : "", review.p1 ? `${review.p1} P1` : ""].filter(Boolean).join(" · ");
  const tone: ReviewChip["tone"] = review.verdict === "OK" ? "ok" : review.verdict === "OK with notes" ? "notes" : review.verdict === "BLOCK" || review.p0 || review.p1 ? "block"
    : review.verdict === "running" || review.verdict === "starting" ? "running" : review.verdict === "failed" || review.verdict === "lost" ? "failed" : "unknown";
  const word = tone === "running" ? "reviewing" : review.verdict;
  return { id: review.id, text: `${word}${counts ? ` · ${counts}` : ""}`, tone, model: review.model };
}

export type ChildRow = {
  name: string; emoji: string; tone: Tone; label: string; profile: string; elapsedSec: number;
  questions: number; toUser: boolean; review?: ReviewChip; ref?: string; order?: string;
  /** MA-13: the TUI has it unread. */
  unread: boolean;
};

export function childRow(child: SnapshotChild): ChildRow {
  const review = child.reviews.at(-1);
  return {
    name: child.name, ...stateOf(child.state), label: child.label, profile: child.profile, elapsedSec: child.elapsedSec,
    questions: child.questions.length, toUser: child.questions.some((question) => question.toUser),
    ...(review ? { review: reviewChip(review) } : {}),
    ...(child.branch || child.commit ? { ref: `${child.branch ?? ""}${child.commit ? `@${child.commit.slice(0, 7)}` : ""}` } : {}),
    ...(child.order ? { order: humanId(child.order) } : {}),
    unread: !!child.unread,
  };
}

export type SessionView = {
  title: string; cwd: string; online: boolean; updated: string;
  goal?: { objective: string; status: string; done: number; total: number; checks: Array<{ text: string; accepted: boolean }> };
  switches: Array<{ name: string; on: boolean; value?: string }>;
  needsYou: Array<{ icon: string; child?: string; text: string }>;
  children: ChildRow[]; unread: number;
};

const NEEDS_ICON = { question: "❓", approval: "🛂", review: "🙋", lead: "👔" } as Record<string, string>;

export function sessionView(snapshot: Snapshot, online: boolean, now: number): SessionView {
  const goal = snapshot.goal;
  const { switches } = snapshot;
  return {
    title: snapshot.title, cwd: snapshot.cwd, online, updated: ago(snapshot.updatedAt, now),
    ...(goal ? { goal: { objective: goal.objective, status: goal.status, done: goal.checks.filter((check) => check.accepted).length, total: goal.checks.length, checks: goal.checks } } : {}),
    switches: [
      { name: "flock", on: switches.flock }, { name: "autospawn", on: switches.autospawn }, { name: "autoclose", on: switches.autoclose },
      { name: "review", on: switches.review !== "off", value: switches.review }, { name: "telegram", on: switches.telegram === "on" || switches.telegram === "error", value: switches.telegram },
    ],
    needsYou: snapshot.needsYou.map((item) => ({ icon: NEEDS_ICON[item.kind] ?? "🙋", ...(item.child ? { child: item.child } : {}), text: item.text })),
    children: snapshot.children.map(childRow),
    unread: snapshot.unread,
  };
}

export type ChildView = ChildRow & {
  state: string;
  questions: number;
  questionList: SnapshotChild["questions"];
  reviews: ReviewChip[];
  feed: FeedRow[];
};

export function childView(snapshot: Snapshot, name: string, now: number): ChildView | undefined {
  const child = snapshot.children.find((item) => item.name === name);
  if (!child) return;
  return { ...childRow(child), state: child.state, questionList: child.questions, reviews: child.reviews.map(reviewChip).reverse(), feed: feedRows(snapshot.feed, now, name).slice(0, 10) };
}

/** `ts`: the event's time (M3: a report line opens the report fetched by it). */
export type FeedRow = { at: string; ts: number; child?: string; kind: string; icon: string; text: string };
const FEED_ICON: Record<string, string> = {
  report: "📨", result: "📦", review: "🦉", gate: "🙋", question: "❓", answer: "💬", order: "📝", info: "💡", status: "🔄", undelivered: "🚧", takeover: "🔁", close: "🏁", note: "📌", error: "🍳",
};

/** Newest first; `child`: only its events. */
export function feedRows(feed: FeedItem[], now: number, child?: string): FeedRow[] {
  return feed.filter((item) => !child || item.child === child).slice().reverse()
    .map((item) => ({ at: clock(item.at, now), ts: item.at, ...(item.child ? { child: item.child } : {}), kind: item.kind, icon: FEED_ICON[item.kind] ?? "•", text: item.text }));
}

/** The children named in the feed, for its filter. */
export const feedChildren = (feed: FeedItem[]) => [...new Set(feed.flatMap((item) => (item.child ? [item.child] : [])))];

/** Haptics: a needs-you card you can act on that wasn't there at the last load (none on the first load). */
export function needsGrew(before: ReadonlySet<string> | undefined, cards: readonly NeedsCard[]): { grew: boolean; keys: Set<string> } {
  const keys = new Set(cards.filter((card) => card.online).map((card) => card.key));
  return { grew: !!before && [...keys].some((key) => !before.has(key)), keys };
}

/** Where the app opens: `?session=<id>` (the card's button) or a `s_<id>` start param, over the tabs. */
export function startRoutes(search: string, startParam?: string): Route[] {
  const query = new URLSearchParams(search);
  const id = query.get("session") ?? (startParam?.startsWith("s_") ? startParam.slice(2) : undefined);
  if (!id) return [{ view: "tabs", tab: "sessions" }];
  const routes: Route[] = [{ view: "tabs", tab: "sessions" }, { view: "session", id, seg: "children", auto: true }];
  // M3: `&child=<name>&view=diff&commit=<hex>` | `view=report&at=<ms>` (MA-3: or `eventAt`) | `view=timeline`.
  const child = query.get("child");
  // MA-3: `&focus=` alone: a card opens Needs you (the card is found once the data is in), `lead` the Lead tab, a report its view.
  const focus = focusFrom(search);
  if (!child && focus) {
    if (focus.kind === "card") return [{ view: "tabs", tab: "needs" }];
    if (focus.kind === "lead") return [{ view: "tabs", tab: "sessions" }, { view: "session", id, seg: "lead" }];
    return [...routes, { view: "report", id, child: focus.child, at: focus.at }];
  }
  if (!child) return routes;
  const view = query.get("view");
  const commit = query.get("commit") ?? "";
  const at = Number(query.get("at") ?? query.get("eventAt"));
  if (view === "timeline") return [...routes, { view: "child", id, child, seg: "timeline" }];
  routes.push({ view: "child", id, child });
  if (view === "diff" && /^[0-9a-f]{7,40}$/i.test(commit)) routes.push({ view: "diff", id, child, commit });
  if (view === "report" && Number.isSafeInteger(at) && at > 0) routes.push({ view: "report", id, child, at });
  return routes;
}

/** MA-3: what a Telegram message's `📲 Open in app` asks for (`?session=<id>&focus=…`), validated; none when it isn't. */
/** rv-47 a card's `report`: a review decision's held report (`view=report&child&eventAt&commit`). */
export type Focus = { kind: "card"; sessionId: string; ref: string; report?: { child: string; at: number; commit?: string } } | { kind: "lead"; sessionId: string } | { kind: "report"; sessionId: string; child: string; at: number };
const FOCUS_TEXT = /^(?=.*\S)[^\u0000-\u001f\u007f]{1,160}$/;
export function focusFrom(search: string): Focus | undefined {
  const query = new URLSearchParams(search);
  const sessionId = query.get("session");
  const focus = query.get("focus");
  if (!sessionId || !focus || !FOCUS_TEXT.test(focus)) return;
  if (focus === "lead") return { kind: "lead", sessionId };
  if (focus.startsWith("report:")) {
    const cut = focus.lastIndexOf(":");
    const child = focus.slice(7, cut);
    const at = Number(focus.slice(cut + 1));
    return child && child.length <= 80 && Number.isSafeInteger(at) && at > 0 ? { kind: "report", sessionId, child, at } : undefined;
  }
  // rv-47: a review decision's link to its held report (checked against the gate once the data is in).
  const child = query.get("child");
  const at = Number(query.get("eventAt") ?? query.get("at"));
  const commit = query.get("commit");
  const report = query.get("view") === "report" && child && child.length <= 80 && Number.isSafeInteger(at) && at > 0
    ? { child, at, ...(commit && /^[0-9a-f]{7,40}$/i.test(commit) ? { commit } : {}) } : undefined;
  return { kind: "card", sessionId, ref: focus, ...(report ? { report } : {}) };
}

/**
 * MA-3: where a card focus lands once the data is in: the card (still waiting), or a toast saying how it settled and its
 * session; none while that session's snapshot isn't loaded.
 */
export function focusOutcome(focus: Extract<Focus, { kind: "card" }>, cards: readonly NeedsCard[], snapshot: Pick<Snapshot, "settled" | "children"> | undefined): { card: string } | { report: { child: string; at: number }; toast?: string } | { toast: string; session: string } | undefined {
  const card = cards.find((item) => item.sessionId === focus.sessionId && item.action?.ref === focus.ref);
  // A review still waiting: its held report (its Review / Skip decide it), else the card.
  if (card) return focus.report ? { report: { child: focus.report.child, at: focus.report.at } } : { card: card.key };
  if (!snapshot) return undefined;
  const settled = snapshot.settled?.find((item) => item.ref === focus.ref);
  const toast = settled ? `already answered: ${settled.text.replace(/^[✓✗⏳]\s*/, "")}` : "no longer waiting";
  // rv-47: settled, a held report is gone; delivered since (its commit's report, a new one), that one opens.
  const wanted = focus.report;
  const commit = wanted?.commit?.toLowerCase();
  const row = wanted && commit ? snapshot.children?.find((child) => child.name === wanted.child && !!child.commit && (child.commit.toLowerCase().startsWith(commit) || commit.startsWith(child.commit.toLowerCase()))) : undefined;
  if (wanted && row?.reportAt && row.reportAt !== wanted.at) return { report: { child: wanted.child, at: row.reportAt }, toast };
  return { toast, session: focus.sessionId };
}

// ── M2: tabs, needs-you cards, actions, compose ──

/** What the app remembers between opens (CloudStorage): the last tab and session. */
/** M3 `diffWrap`, `diffSize`: the diff viewer's line wrap and font size (px). */
export type Remembered = { tab?: Tab; session?: string; diffWrap?: boolean; diffSize?: number };

/**
 * The tab the app opens on: Needs you whenever something waits on you; else the remembered tab (never an empty
 * Needs you); else Sessions.
 */
export function initialTab(needs: number, remembered: Remembered | undefined): Tab {
  if (needs > 0) return "needs";
  return remembered?.tab && remembered.tab !== "needs" && TABS.includes(remembered.tab) ? remembered.tab : "sessions";
}

/** The routes to open with: a deep link wins; else the tab, and the remembered session over it when it still exists. */
export function openingRoutes(deepLink: Route[], needs: number, remembered: Remembered | undefined, sessions: readonly string[]): Route[] {
  if (deepLink.length > 1) return deepLink;
  const tab = initialTab(needs, remembered);
  const session = tab !== "needs" && remembered?.session && sessions.includes(remembered.session) ? remembered.session : undefined;
  return session ? [{ view: "tabs", tab }, { view: "session", id: session, seg: "children", auto: true }] : [{ view: "tabs", tab }];
}

const NEEDS_LABEL: Record<NeedsYou["kind"], { icon: string; label: string }> = {
  question: { icon: "❓", label: "Question" }, approval: { icon: "🛂", label: "Launch approval" }, review: { icon: "🙋", label: "Review decision" }, lead: { icon: "👔", label: "The lead asks" },
};

/** One needs-you card: `key` is stable across refreshes (session and ref), `action` absent when only the laptop can settle it. */
export type NeedsCard = {
  key: string; sessionId: string; session: string; online: boolean; icon: string; label: string; child?: string; text: string;
  waited?: string; since?: number; action?: NeedsYouAction; disabled?: string;
  /** M3, a review decision: its commit (View diff) and its report's time (Report). */
  commit?: string; reportAt?: number;
};

/** Why acting is off right now (both are explained on the card or the compose bar), or undefined. */
/** rv-54: a session that stopped publishing (telegram off) takes no actions; it is turned back on in the TUI. */
export const PUBLISHING_OFF = "Publishing is off: turn it on in the TUI with /fl telegram on";
/** MA-15: what the app shows came from the device's cache: no action until live data replaces it. */
export const CACHED_BLOCK = "Cached data: actions are off until it's refreshed (refreshing…).";
export function actBlocked(online: boolean, network: boolean, accepting = true, cached = false): string | undefined {
  if (cached) return CACHED_BLOCK;
  if (!network) return "No connection to the relay: actions are off until it's back.";
  if (!online) return "Pi is offline: actions are off until the session is back.";
  if (!accepting) return PUBLISHING_OFF;
  return undefined;
}
/** rv-54: it takes actions: not its last snapshot before publishing ended, nor one that says publishing is off. */
export const takesActions = (snapshot: Pick<Snapshot, "accepting" | "switches"> | undefined) => !snapshot || (snapshot.accepting !== false && snapshot.switches?.telegram !== "off");

/** Every needs-you item of every session, oldest waiting first; offline sessions' items are listed but can't be acted on. */
export function needsCards(sessions: ReadonlyArray<{ summary: SessionSummary; snapshot?: Snapshot }>, now: number, network = true, cached: (sessionId: string) => boolean = () => false): NeedsCard[] {
  const cards = sessions.flatMap(({ summary, snapshot }) => (snapshot?.needsYou ?? []).map((item, i) => {
    const { icon, label } = NEEDS_LABEL[item.kind] ?? { icon: "🙋", label: "Needs you" };
    const blocked = item.action ? actBlocked(summary.online, network, takesActions(snapshot), cached(summary.sessionId)) : undefined;
    return {
      key: `${summary.sessionId}:${item.action?.ref ?? `${item.kind}-${i}`}`, sessionId: summary.sessionId, session: summary.title, online: summary.online, icon, label,
      // A dialog's text opens with its own emoji (`🛂 Launch …`); the card shows the kind's already.
      ...(item.child ? { child: item.child } : {}), text: item.text.replace(/^(?:\p{Extended_Pictographic}|\uFE0F|\u200D)+\s*/u, ""),
      ...(item.since ? { since: item.since, waited: ago(item.since, now).replace(/ ago$/, "") } : {}),
      ...(item.action ? { action: item.action } : {}), ...(blocked ? { disabled: blocked } : {}),
      ...(item.commit ? { commit: item.commit } : {}), ...(item.reportAt ? { reportAt: item.reportAt } : {}),
    };
  }));
  return cards.sort((a, b) => Number(b.online) - Number(a.online) || (a.since ?? Infinity) - (b.since ?? Infinity));
}

/** The Needs you tab's badge: what you can act on now (online sessions only). */
export const needsBadge = (cards: readonly NeedsCard[]) => cards.filter((card) => card.online).length;

/**
 * An action's state on its card or the compose bar: `sending` (the POST), then the relay's statuses, or `failed` when the
 * POST itself failed (no connection, 4xx/5xx), which may be retried.
 */
export type Pending = { id: string; key: string; said: string; status: ActionStatus | "sending" | "failed" | "unknown"; message?: string; at: number };
export type PendingView = { tone: "busy" | "ok" | "warn" | "error"; text: string; settled: boolean; retry: boolean };

export function pendingView(pending: Pending): PendingView {
  switch (pending.status) {
    case "sending": return { tone: "busy", text: `Sending ${pending.said}…`, settled: false, retry: false };
    case "queued": case "picked": return { tone: "busy", text: `Sent · waiting for Pi…`, settled: false, retry: false };
    case "building": return { tone: "busy", text: "Building…", settled: false, retry: false };
    case "done": return { tone: "ok", text: pending.message || `✓ ${pending.said}`, settled: true, retry: false };
    case "already": return { tone: "warn", text: pending.message || "Already answered", settled: true, retry: false };
    case "rejected": return { tone: "warn", text: pending.message || "Not done", settled: true, retry: false };
    case "expired": return { tone: "error", text: pending.message || "Pi didn't take it in time", settled: true, retry: true };
    case "error": return { tone: "error", text: pending.message || "Pi couldn't do it", settled: true, retry: true };
    case "failed": return { tone: "error", text: pending.message || "Couldn't send", settled: true, retry: true };
    // rv-43: the relay no longer knows it (restarted, or long settled): it may have run, so it is never sent again.
    case "unknown": return { tone: "warn", text: pending.message || "Outcome unknown: the relay no longer has it. Check the session before you try again.", settled: true, retry: false };
  }
}

/** A newer state for a pending action; never back from a settled one (an SSE event may come after a poll did). */
export function advance(pending: Pending, status: Pending["status"], message?: string): Pending {
  const order: Record<Pending["status"], number> = { sending: 0, queued: 1, picked: 2, building: 2.5, done: 3, already: 3, rejected: 3, error: 3, expired: 3, failed: 3, unknown: 3 };
  // A failed POST may be retried (the same id: the relay keeps it idempotent); anything else settled stays settled.
  if (pending.status !== "failed" && (order[pending.status] === 3 || order[status] < order[pending.status])) return pending;
  const { message: _old, ...rest } = pending;
  return { ...rest, status, ...(message ? { message } : {}) };
}

/** Haptics for a pending action's change: success, an error, or none. */
export function hapticFor(before: Pending["status"], after: Pending["status"]): "success" | "error" | "warning" | undefined {
  if (before === after) return;
  if (after === "done") return "success";
  if (after === "already" || after === "rejected" || after === "unknown") return "warning";
  if (after === "error" || after === "expired" || after === "failed") return "error";
  return;
}

/** What a compose sheet sends: a steer for the lead, an order for a child, a free-text answer. */
/** MA-2 `comment`: a draft comment on a diff line (saved here, sent later as one order: no connection needed). */
export type ComposeTarget = { kind: "steer" } | { kind: "order"; child: string } | { kind: "answer"; ref: string; prompt: string } | { kind: "comment"; file: string; anchor: string; line: number; editing: boolean };
export type ComposeView = { title: string; label: string; placeholder: string; canSend: boolean; reason?: string; count: string; over: boolean };

/** The compose sheet: its title and button by target (steer vs new turn from `busy`), and whether it may send. */
export function composeView(target: ComposeTarget, text: string, { busy, online, network, accepting = true }: { busy?: boolean; online: boolean; network: boolean; accepting?: boolean }): ComposeView {
  const trimmed = text.trim();
  const over = text.length > ACTION_TEXT_MAX;
  const reason = (target.kind === "comment" ? undefined : actBlocked(online, network, accepting)) ?? (over ? `At most ${ACTION_TEXT_MAX} characters.` : undefined);
  const base = { canSend: !reason && trimmed.length > 0, ...(reason ? { reason } : {}), count: `${text.length}/${ACTION_TEXT_MAX}`, over };
  if (target.kind === "order") return { title: `Order ${target.child}`, label: "Send order", placeholder: `What should ${target.child} do next?`, ...base };
  if (target.kind === "answer") return { title: "Your answer", label: "Send answer", placeholder: "Type your answer", ...base };
  if (target.kind === "comment") return { title: `${target.editing ? "Edit comment" : "Comment"} · ${target.file.split("/").at(-1)}:${target.line}`, label: "Save comment", placeholder: "What should change here?", ...base };
  return busy
    ? { title: "Steer the lead", label: "Steer", placeholder: "The lead is working: this goes into its current turn", ...base }
    : { title: "Message the lead", label: "Start a turn", placeholder: "The lead is idle: this starts a new turn", ...base };
}

/** The Feed tab: every session's events, newest first, with the session they came from; `session` filters. */
export function mergedFeed(sessions: ReadonlyArray<{ summary: SessionSummary; snapshot?: Snapshot }>, now: number, session?: string): Array<FeedRow & { session: string; sessionId: string; ts: number }> {
  return sessions.filter(({ summary }) => !session || summary.sessionId === session)
    .flatMap(({ summary, snapshot }) => (snapshot?.feed ?? []).map((item) => ({ ...feedRows([item], now)[0], session: summary.title, sessionId: summary.sessionId, ts: item.at })))
    .sort((a, b) => b.ts - a.ts).slice(0, 100);
}

// ── M3: diff, report, timeline ──

/** A file longer than this starts collapsed (tap to expand); the viewer shows this many lines before `Show more`. */
export const COLLAPSE_OVER = 400;
export const DIFF_BUDGET = 2_000;

export type DiffFileView = {
  file: string; added: number; removed: number; binary: boolean; lines: number; collapsed: boolean; shown: number; statOnly: boolean;
  hunks: DiffArtifact["files"][number]["hunks"];
};
export type DiffView = {
  summary: { files: number; added: number; removed: number; text: string };
  list: Array<{ file: string; added: number; removed: number; binary: boolean; plus: number; minus: number }>;
  files: DiffFileView[]; banner?: string; shownLines: number; more: number;
};

/** Five blocks of +/−, like `git diff --stat`'s bar; a side with any lines gets at least one. */
function bar(added: number, removed: number): { plus: number; minus: number } {
  const total = added + removed;
  if (!total) return { plus: 0, minus: 0 };
  let plus = Math.round((5 * added) / total);
  if (added && !plus) plus = 1;
  if (removed && plus === 5) plus = 4;
  return { plus, minus: removed ? 5 - plus : 0 };
}

/**
 * The diff viewer's model: totals, a bar per file, and per file its lines, collapsed past COLLAPSE_OVER unless the
 * user expanded it (`expanded`), with `budget` lines shown in all (progressive: `more` are left for `Show more`).
 */
export function diffView(artifact: DiffArtifact, expanded: ReadonlySet<string>, budget = DIFF_BUDGET): DiffView {
  const stat = new Map(artifact.stat.map((row) => [row.file, row]));
  const list = (artifact.stat.length ? artifact.stat : artifact.files.map((file) => ({ file: file.file, added: 0, removed: 0, binary: file.binary }))).map((row) => ({
    file: row.file, added: row.added, removed: row.removed, binary: !!row.binary, ...bar(row.added, row.removed),
  }));
  const source = artifact.files.length ? artifact.files : artifact.stat.map((row) => ({ file: row.file, hunks: [], binary: row.binary, statOnly: true }));
  let left = budget;
  let shownLines = 0;
  let total = 0;
  const files = source.map((file): DiffFileView => {
    const lines = file.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0);
    const collapsed = lines > COLLAPSE_OVER && !expanded.has(file.file);
    const shown = collapsed ? 0 : Math.min(lines, left);
    if (!collapsed) {
      left -= shown;
      shownLines += shown;
      total += lines;
    }
    const row = stat.get(file.file);
    return {
      file: file.file, added: row?.added ?? 0, removed: row?.removed ?? 0, binary: !!(file.binary ?? row?.binary), lines, collapsed, shown,
      statOnly: "statOnly" in file && !!file.statOnly, hunks: file.hunks,
    };
  });
  const added = list.reduce((sum, row) => sum + row.added, 0);
  const removed = list.reduce((sum, row) => sum + row.removed, 0);
  return {
    summary: { files: list.length, added, removed, text: `${list.length} file${list.length === 1 ? "" : "s"} · +${added} −${removed}` },
    list, files, ...(artifact.truncated ? { banner: artifact.note ?? "Too large: only part of it is here." } : {}), shownLines, more: total - shownLines,
  };
}

/** The safe markdown subset: no HTML, ever: every node is data, rendered as text nodes (app.ts). */
export type Inline = { t: "text" | "code" | "b"; s: string } | { t: "a"; href: string; s: string };
export type Block = { t: "h"; level: number; inline: Inline[] } | { t: "p"; inline: Inline[] } | { t: "ul" | "ol"; items: Inline[][] } | { t: "code"; lang: string; text: string };

const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>()[\]]+)/gi;
/** `code`, **bold**, [text](http(s) url) and bare http(s) URLs; anything else (another scheme, HTML) stays text. */
export function inline(text: string): Inline[] {
  const out: Inline[] = [];
  const push = (node: Inline) => {
    const last = out.at(-1);
    if (node.t === "text" && last?.t === "text") last.s += node.s;
    else if (node.t !== "text" || node.s) out.push(node);
  };
  let at = 0;
  for (const match of text.matchAll(INLINE)) {
    push({ t: "text", s: text.slice(at, match.index) });
    if (match[1]) push({ t: "code", s: match[1].slice(1, -1) });
    else if (match[2]) push({ t: "b", s: match[2].slice(2, -2) });
    else if (match[3]) push({ t: "a", href: match[4], s: match[3] });
    else {
      // A URL's trailing punctuation belongs to the sentence.
      const url = match[5].replace(/[.,;:!?]+$/, "");
      push({ t: "a", href: url, s: url });
      push({ t: "text", s: match[5].slice(url.length) });
    }
    at = match.index! + match[0].length;
  }
  push({ t: "text", s: text.slice(at) });
  return out;
}

/** Headings, lists, fenced code, paragraphs. */
export function markdown(text: string): Block[] {
  const blocks: Block[] = [];
  const lines = text.split(/\r?\n/);
  let para: string[] = [];
  const flush = () => {
    if (para.length) blocks.push({ t: "p", inline: inline(para.join("\n")) });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*```(\S*)/.exec(line);
    if (fence) {
      flush();
      const body: string[] = [];
      while (++i < lines.length && !/^\s*```/.test(lines[i])) body.push(lines[i]);
      blocks.push({ t: "code", lang: fence[1], text: body.join("\n") });
      continue;
    }
    const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    const item = /^\s*(?:([-*+])|\d+[.)])\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      blocks.push({ t: "h", level: heading[1].length, inline: inline(heading[2]) });
    } else if (item) {
      flush();
      const t = item[1] ? "ul" : "ol";
      const last = blocks.at(-1);
      if (last?.t === t) last.items.push(inline(item[2]));
      else blocks.push({ t, items: [inline(item[2])] });
    } else if (!line.trim()) flush();
    else para.push(line);
  }
  flush();
  return blocks;
}

const STATUS_TONE: Record<string, Tone> = { done: "done", partial: "reported", blocked: "failed", failed: "failed", cancelled: "interrupted" };
export type ReportView = { title: string; status: string; tone: Tone; ref?: string; order?: string; commit?: string; sections: Array<{ heading: string; blocks: Block[] }> };
export function reportView(report: ReportArtifact): ReportView {
  const ref = report.branch || report.commit ? `${report.branch ?? ""}${report.commit ? `@${report.commit.slice(0, 7)}` : ""}` : undefined;
  return {
    title: report.title, status: report.status, tone: STATUS_TONE[report.status] ?? "ready", ...(ref ? { ref } : {}), ...(report.re ? { order: humanId(report.re) } : {}),
    ...(report.commit ? { commit: report.commit } : {}), sections: report.sections.map((section) => ({ heading: section.heading, blocks: markdown(section.text) })),
  };
}

export type TimelineRow = {
  icon: string; kind: TimelineArtifact["items"][number]["kind"]; id?: string; title: string; time: string;
  chip?: { text: string; tone: "ok" | "block" | "warn" | "running" | "failed" }; fixes?: { label: string; index: number };
  opens?: { report?: number; diff?: string };
};
const TIMELINE_ICON = { order: "📝", report: "📨", review: "🦉", question: "❓", answer: "💬", note: "📌" } as const;

function verdictChip(item: TimelineArtifact["items"][number]): TimelineRow["chip"] {
  const counts = [item.p0 ? `${item.p0}·P0` : "", item.p1 ? `${item.p1}·P1` : ""].filter(Boolean).join(" ");
  if (item.verdict === "BLOCK" || item.p0 || item.p1) return { text: `✗ ${item.verdict === "BLOCK" ? "BLOCK" : item.verdict}${counts ? ` ${counts}` : ""}`, tone: "block" };
  if (item.verdict === "OK" || item.verdict === "OK with notes") return { text: `✓ ${item.verdict}`, tone: "ok" };
  if (item.verdict === "running" || item.verdict === "starting") return { text: "◉ reviewing", tone: "running" };
  return item.verdict ? { text: `! ${item.verdict}`, tone: "failed" } : undefined;
}

/** The child's history: icons, verdict chips, `↻ fixes rv-N` linking an order to its review, what a tap opens. */
export function timelineView(timeline: TimelineArtifact, now: number): TimelineRow[] {
  return timeline.items.map((item, index) => {
    const chip = item.kind === "review" ? verdictChip(item)
      : item.kind === "report" && item.status ? { text: item.status, tone: item.status === "done" ? "ok" as const : item.status === "blocked" || item.status === "failed" ? "block" as const : "warn" as const } : undefined;
    const target = item.fixes ? timeline.items.slice(0, index).findLastIndex((other) => other.kind === "review" && other.id === item.fixes) : -1;
    const opens = item.kind === "report" ? { report: item.at, ...(item.commit ? { diff: item.commit } : {}) } : item.kind === "review" && item.commit ? { diff: item.commit } : undefined;
    return {
      icon: TIMELINE_ICON[item.kind], kind: item.kind, ...(item.id ? { id: item.id } : {}), title: item.title, time: clock(item.at, now),
      ...(chip ? { chip } : {}), ...(item.fixes ? { fixes: { label: `↻ fixes ${item.fixes}`, index: target } } : {}), ...(opens ? { opens } : {}),
    };
  });
}

/** Telegram's BottomButton (`main`) and SecondaryButton for a view: the contextual action, the alternative; none elsewhere. */
export type BottomButtons = { main?: { text: string; act: string }; secondary?: { text: string; act: string } };
/** MA-2 `comments`: drafts on this diff: the MainButton sends them, the report link moves to the SecondaryButton. */
/** rv-46 `sending`: those comments are on their way: no second send until it settles. */
export function bottomButtons(route: Route, ctx: { gate?: { ref: string; commit?: string }; commit?: string; reportAt?: number; fromReport?: boolean; comments?: number; sending?: boolean }): BottomButtons {
  if (route.view === "report") {
    if (ctx.gate) return { main: { text: "🦉 Review", act: "gate-review" }, secondary: { text: "Skip", act: "gate-skip" } };
    return ctx.commit ? { main: { text: "View diff", act: "open-diff" } } : {};
  }
  if (route.view === "diff") {
    const main = ctx.fromReport ? { text: "Back to report", act: "back" } : ctx.reportAt ? { text: "Open report", act: "open-report" } : undefined;
    const secondary = ctx.gate && !ctx.fromReport ? { text: "🦉 Review", act: "gate-review" } : undefined;
    const n = `${ctx.comments} comment${ctx.comments === 1 ? "" : "s"}`;
    if (ctx.comments) return { main: ctx.sending ? { text: `Sending ${n}…`, act: "sending" } : { text: `Send ${n}`, act: "send-comments" }, ...(secondary ?? main ? { secondary: secondary ?? main! } : {}) };
    return { ...(main ? { main } : {}), ...(secondary ? { secondary } : {}) };
  }
  return {};
}

/** A fetch on its way: queued → picked → building → ready (step 0-3), or why not. */
export function fetchProgress(status: Pending["status"], what: "diff" | "report" | "timeline" | "conversation" | "pane", message?: string): { text: string; done: boolean; error: boolean; step: number } {
  if (status === "sending" || status === "queued") return { text: "Asking Pi…", done: false, error: false, step: 0 };
  if (status === "picked") return { text: "Pi took it…", done: false, error: false, step: 1 };
  if (status === "building") return { text: what === "pane" ? "Capturing the pane…" : `Building the ${what}…`, done: false, error: false, step: 2 };
  if (status === "done") return { text: "Ready", done: true, error: false, step: 3 };
  const fallback: Partial<Record<Pending["status"], string>> = { expired: "Pi didn't answer in time.", unknown: "The relay lost it: try again.", failed: "Couldn't ask Pi.", error: "Pi couldn't build it." };
  return { text: message || fallback[status] || "Not available.", done: true, error: true, step: 3 };
}

/**
 * rv-44: the open review decision a report or diff view may act on: this session's gate card for this child whose
 * commit is the view's (a report also by its time, when the gate knows its report's). An older report, or one of
 * another commit, gets none: its buttons never decide a newer review.
 */
export function gateForView(cards: readonly NeedsCard[], sessionId: string, view: { child: string; commit?: string; at?: number }): NeedsCard | undefined {
  if (!view.commit) return;
  const commit = view.commit.toLowerCase();
  return cards.find((card) => {
    if (card.sessionId !== sessionId || card.child !== view.child || card.action?.kind !== "gate" || !card.commit) return false;
    const gate = card.commit.toLowerCase();
    if (!gate.startsWith(commit) && !commit.startsWith(gate)) return false;
    return view.at === undefined || card.reportAt === undefined || card.reportAt === view.at;
  });
}

// ── MA-1: the session's Lead segment ──

const itemKey = (item: ConversationItem) => `${item.role}:${item.at}`;

/** rv-45 5: each once by its key, oldest first; a cut preview gives way to the whole text, never the other way. */
function mergeItems(known: readonly ConversationItem[], incoming: readonly ConversationItem[]): { items: ConversationItem[]; fresh: ConversationItem[] } {
  const byKey = new Map(known.map((item) => [itemKey(item), item]));
  const fresh: ConversationItem[] = [];
  for (const item of incoming) {
    const have = byKey.get(itemKey(item));
    if (!have) fresh.push(item);
    if (!have || (have.cut && !item.cut)) byKey.set(itemKey(item), item);
  }
  return { items: [...byKey.values()].sort((a, b) => a.at - b.at), fresh };
}
const newestAt = (items: readonly ConversationItem[]) => items.reduce((max, item) => Math.max(max, item.at), 0);

/**
 * The fetched conversation with the snapshot's last RECENT_MAX: each once, oldest first. `added`: lead replies new
 * here (a soft haptic). `gap`: a full `recent` none of which we have, all newer than what we have: turns in between
 * may be missing.
 */
export function mergeConversation(known: readonly ConversationItem[], recent: readonly ConversationItem[] | undefined): { items: ConversationItem[]; added: number; gap: boolean } {
  const { items, fresh } = mergeItems(known, recent ?? []);
  const gap = known.length > 0 && fresh.length >= RECENT_MAX && fresh[0].at > newestAt(known);
  return { items, added: fresh.filter((item) => item.role === "lead").length, gap };
}

/**
 * rv-45 4: a session's conversation in the app: what was fetched and came with snapshots. `more`: earlier items exist
 * before the first. `gap`: turns may be missing after `since` (what we had before a reconnect); `cursor`: the next page
 * to fetch for it (none: the latest), moving back until a page meets `since`.
 */
export type ConversationState = { items: ConversationItem[]; more: boolean; gap?: { since: number; cursor?: number } };

/** A fetched page (`before`: what it was asked before; none: the latest) joins the state. */
export function conversationPage(state: ConversationState | undefined, page: ConversationArtifact, before?: number): ConversationState {
  if (!state) return { items: page.items, more: !!page.truncated };
  const { items } = mergeItems(state.items, page.items);
  if (state.gap && before === state.gap.cursor) {
    const meets = !page.truncated || !page.items.length || page.items[0].at <= state.gap.since;
    return { items, more: state.more, ...(meets ? {} : { gap: { since: state.gap.since, cursor: page.items[0].at } }) };
  }
  // A page from before our first item says whether there is more; any other (the latest, a whole reply) doesn't.
  const first = state.items[0]?.at;
  return { ...state, items, ...(before !== undefined && (first === undefined || before <= first) ? { more: !!page.truncated } : {}) };
}

/** A snapshot's `recent` joins the state (previews); a full window none of which we had opens a gap. */
export function conversationRecent(state: ConversationState | undefined, recent: readonly ConversationItem[] | undefined): { state?: ConversationState; added: number } {
  if (!state) return { added: 0 };
  const merged = mergeConversation(state.items, recent);
  const gap = state.gap ?? (merged.gap ? { since: newestAt(state.items) } : undefined);
  return { state: { items: merged.items, more: state.more, ...(gap ? { gap } : {}) }, added: merged.added };
}

/** The page to fetch next to fill a gap (`before` none: the latest), if there is one; a failed one is asked again. */
export const conversationNext = (state: ConversationState | undefined): { before: number | undefined } | undefined => (state?.gap ? { before: state.gap.cursor } : undefined);

/**
 * A cut preview's "Show full reply": its fetch on the way (rv-52: done too, its artifact still downloading), or why it
 * failed (shown with it, the tap asks again).
 */
export function fullReplyView(pending: Pending | undefined, error: string | undefined): { label: string; loading: boolean; failed?: string } {
  if (pending && (!pendingView(pending).settled || pending.status === "done")) return { label: "Loading…", loading: true };
  const failed = error ?? (pending ? fetchProgress(pending.status, "conversation", pending.message).text : undefined);
  return failed ? { label: "Try again", loading: false, failed } : { label: "Show full reply", loading: false };
}

/** rv-45 6: the Lead badge: lead replies (by key) newer than the last seen, kept across updates until Lead is opened. */
export function unseenReplies(unseen: ReadonlySet<string>, recent: readonly ConversationItem[] | undefined, seenAt: number): Set<string> {
  return new Set([...unseen, ...(recent ?? []).filter((item) => item.role === "lead" && item.at > seenAt).map(itemKey)]);
}

/** A message I sent from the app (a steer or a new turn), by its action. `at`: when sent (the phone's clock). */
export type Outgoing = { id: string; text: string; status: Pending["status"]; message?: string; at?: number };
export type OutboxBubble = { key: string; text: string; state: "sending" | "sent" | "error"; note?: string };
const sameText = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();
/** Allowed between the phone's clock and Pi's when matching a sent message to the stored one. */
const OUTBOX_SKEW_MS = 5 * 60_000;
/**
 * The grey bubbles of messages on their way: sending, then sent (waiting for the lead to take it), until the stored
 * message (the app's, the same text, one each) replaces it; an action that failed shows why.
 */
export function outboxView(outbox: readonly Outgoing[], items: readonly ConversationItem[]): OutboxBubble[] {
  const taken = new Set<ConversationItem>();
  return outbox.flatMap((sent): OutboxBubble[] => {
    const real = items.find((item) => !taken.has(item) && item.role === "user" && item.source === "miniapp" && sameText(item.text, sent.text) && (sent.at === undefined || item.at >= sent.at - OUTBOX_SKEW_MS));
    if (real) return taken.add(real), [];
    const failed = ["rejected", "error", "expired", "failed", "unknown"].includes(sent.status);
    const state = failed ? "error" : sent.status === "done" || sent.status === "already" ? "sent" : "sending";
    return [{ key: `out:${sent.id}`, text: sent.text, state, ...(failed ? { note: sent.message || "Not sent." } : {}) }];
  });
}

/** Opening a session: Children when something there waits on you, else the Lead conversation. */
export const openingSegment = (snapshot: Pick<Snapshot, "needsYou">): Segment => (snapshot.needsYou.length ? "children" : "lead");

const SOURCE_TAG: Record<NonNullable<ConversationItem["source"]>, string> = { tui: "TUI", telegram: "Telegram", miniapp: "App" };
/** A new group after this long; a time stamp above one after GROUP_STAMP_MS (or on a new day). */
const GROUP_MS = 5 * 60_000;
const GROUP_STAMP_MS = 10 * 60_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dayOf = (at: number) => new Date(at).toDateString();
/** `09:30` today, `Yesterday 09:30`, else `14 Dec 09:30` (local time). */
export function stampText(at: number, now: number): string {
  const date = new Date(at);
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  if (dayOf(at) === dayOf(now)) return time;
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  return dayOf(at) === yesterday.toDateString() ? `Yesterday ${time}` : `${date.getDate()} ${MONTHS[date.getMonth()]} ${time}`;
}

export type ConversationGroup = { key: string; side: "left" | "right"; tag?: string; stamp?: string; bubbles: Array<{ key: string; at: number; blocks: Block[] }> };
/** Chat bubbles: the lead on the left, me on the right with where I sent it from; one group per sender run. */
export function conversationView(items: readonly ConversationItem[], now: number): ConversationGroup[] {
  const groups: ConversationGroup[] = [];
  let last: ConversationItem | undefined;
  for (const item of items) {
    const stamp = !last || item.at - last.at >= GROUP_STAMP_MS || dayOf(item.at) !== dayOf(last.at);
    const joins = last && !stamp && last.role === item.role && last.source === item.source && item.at - last.at <= GROUP_MS;
    const bubble = { key: itemKey(item), at: item.at, blocks: markdown(item.text) };
    if (joins) groups.at(-1)!.bubbles.push(bubble);
    else groups.push({ key: `g:${itemKey(item)}`, side: item.role === "lead" ? "left" : "right", ...(item.role === "user" && item.source ? { tag: SOURCE_TAG[item.source] } : {}), ...(stamp ? { stamp: stampText(item.at, now) } : {}), bubbles: [bubble] });
    last = item;
  }
  return groups;
}


/** A session's segments, in order: the Lead first once there is a conversation. */
export const sessionSegments = (recent: readonly ConversationItem[] | undefined): Segment[] => (recent?.length ? ["lead", "children", "goal", "feed"] : ["children", "goal", "feed", "lead"]);

// ── MA-5: closing a child from the app ──

/** In a turn, asking, or waiting for a launch approval. A stalled child closes (the lead's call: a stuck turn is what you close). */
const BUSY_STATES = new Set<SnapshotChild["state"]>(["starting", "active", "working", "asking", "approval"]);
/** Why a child can't be closed from the app (Pi checks again): it works, asks, waits for a launch approval, or is reviewed. */
export function closeProblem(child: SnapshotChild): string | undefined {
  if (!child.canOrder) return "a gate reviewer closes with its review";
  if (BUSY_STATES.has(child.state)) return "busy: ask the lead or stop it first";
  if (child.reviews.some((review) => review.verdict === "running" || review.verdict === "starting")) return "a review is running";
  return undefined;
}

/** The close's confirm: what goes and what stays, and an unmerged branch warned (Telegram's 256 characters at most). */
/** rv-51: what a Retry puts before a confirm; a close confirm leaves room for it. */
export const RETRY_PREFIX = "Try again? ";
export function closeConfirmText(child: SnapshotChild): string {
  const cut = (text: string, max: number) => ([...text].length <= max ? text : `${[...text].slice(0, Math.max(1, max - 1)).join("")}…`);
  const stalled = child.state === "stalled";
  // rv-49: the merge is its own fact (`merged`), whatever the state says (a reported or failed child's isn't checked there).
  const unmerged = child.state === "unmerged" || child.merged === false;
  const text = (name: number, branch: number) => {
    const head = `Close ${cut(child.name, name)}? Its pane and session close; the worktree stays.`;
    const warnings = [
      ...(stalled ? [`⚠️ ${cut(child.name, name)} is stalled: closing ends its current turn.`] : []),
      ...(unmerged ? [`⚠️ ${child.branch ? cut(child.branch, branch) : "its branch"} is not merged`] : []),
    ];
    return warnings.length ? `${head}\n\n${warnings.join("\n")}` : head;
  };
  // rv-51: Telegram's confirm holds 256 characters, a Retry's prefix included: the names (the free part) give way, never
  // a warning. The fixed text takes under 150, so the names always keep a few characters.
  const fits = (value: string) => [...value].length <= 256 - RETRY_PREFIX.length;
  let name = 80;
  let branch = 60;
  while (!fits(text(name, branch)) && (name > 8 || branch > 8)) {
    if (branch >= name && branch > 8) branch--;
    else name--;
  }
  return text(name, branch);
}

/** rv-51: a keepalive for a session the list has online is only that; offline (or not listed): Pi back, fetch it. */
export const keepaliveOnly = (event: { keepalive?: true }, summary: { online: boolean } | undefined) => !!event.keepalive && summary?.online === true;


// ── MA-6: Remote actions (24 h) ──

export const REMOTE_WINDOW_MS = 24 * 3600_000;
/** MA-17 `time`: a window (filters.ts timeStart) within the 24 h. */
export type RemoteFilter = { surface: "all" | RemoteSurface; result: "all" | RemoteResult; time?: "1h" | "today" | "week" };
export type RemoteRow = RemoteEntry & { key: string };
export type RemoteGroup = { sessionId: string; title: string; entries: RemoteRow[] };

/** `close db`, `answer api/q-2`, `steer the lead`. */
export const remoteTitle = (entry: RemoteEntry) => `${entry.action}${entry.ref ?? entry.target ? ` ${entry.ref ?? entry.target}` : entry.action === "steer" || entry.action === "stop" ? " the lead" : ""}`;

/** The last 24 h by session (the one with the newest first), newest first, as filtered; sessions with none left out. */
export function remoteGroups(sessions: ReadonlyArray<{ summary: SessionSummary; snapshot?: Snapshot }>, filter: RemoteFilter, now: number): RemoteGroup[] {
  return sessions.flatMap(({ summary, snapshot }) => {
    const entries = (snapshot?.remote ?? []).map((entry, i): RemoteRow => ({ ...entry, key: `${summary.sessionId}:${entry.at}:${i}` }))
      .filter((entry) => entry.at >= now - REMOTE_WINDOW_MS && (!filter.time || entry.at >= timeStart(filter.time, now)) && (filter.surface === "all" || entry.surface === filter.surface) && (filter.result === "all" || entry.result === filter.result))
      .sort((a, b) => b.at - a.at);
    return entries.length ? [{ sessionId: summary.sessionId, title: summary.title, entries }] : [];
  }).sort((a, b) => b.entries[0].at - a.entries[0].at);
}

/** What a tap opens while it is still there: the item's card, else its child, else (the lead's) the session; or why not. */
export function remoteOpen(entry: RemoteEntry, sessionId: string, snapshot: Snapshot | undefined, cards: readonly NeedsCard[]): { card: string } | { child: string } | { session: string } | { toast: string } {
  if (!snapshot) return { toast: "that session is gone" };
  const card = entry.ref ? cards.find((item) => item.sessionId === sessionId && item.action?.ref === entry.ref) : undefined;
  if (card) return { card: card.key };
  if (entry.target) return snapshot.children.some((child) => child.name === entry.target) ? { child: entry.target } : { toast: `${entry.target} is no longer there` };
  if (entry.ref) return { toast: `${entry.ref} is no longer waiting` };
  return { session: sessionId };
}

// ── MA-7: health and freshness ──

/** Live while the relay heard from Pi this recently (a keepalive comes every 30 s); stale after STALE_MS (the relay's offline). */
export const LIVE_MS = 45_000;
export const STALE_MS = 90_000;
export type Freshness = { tone: "live" | "recent" | "stale"; text: string };
/** How fresh a session is, from the relay's `ageMs` aged on this clock; undefined: unknown (an older relay). */
export function freshness(ageMs: number | undefined): Freshness | undefined {
  if (ageMs === undefined || !Number.isFinite(ageMs)) return undefined;
  if (ageMs < LIVE_MS) return { tone: "live", text: "live" };
  if (ageMs <= STALE_MS) return { tone: "recent", text: `${Math.round(ageMs / 1000)} s` };
  const min = Math.max(1, Math.floor(ageMs / 60_000));
  return { tone: "stale", text: `stale ${min < 60 ? `${min} min` : `${Math.floor(min / 60)} h`}` };
}

export type HealthBanner = { reason: "relay" | "pi" | "polling"; text: string; retry?: "refresh" | "reconnect" };
/**
 * Why what is shown may be old, most likely cause first: the relay can't be reached (Pi's age then says nothing); Pi
 * hasn't been heard from for over STALE_MS (`ageMs`, a session's); the live stream has been down that long (polling).
 */
export function healthBanner(input: { network: boolean; live: "connecting" | "live" | "polling" | "offline"; ageMs?: number; streamDownMs: number }): HealthBanner | undefined {
  if (!input.network) return { reason: "relay", text: "Relay unreachable: showing the last data. Check your connection.", retry: "refresh" };
  if (input.ageMs !== undefined && input.ageMs > STALE_MS) return { reason: "pi", text: `Pi offline or the lead quit: no update for ${freshness(input.ageMs)!.text.replace(/^stale /, "")}. /fl telegram on in the lead brings it back.` };
  if (input.live === "polling" && input.streamDownMs > STALE_MS) return { reason: "polling", text: "Updates paused: the live stream is down, polling every few seconds.", retry: "reconnect" };
  return undefined;
}

/** MA-18 `fix`: a failing check's "Fix this" (fixFor). */
export type HealthRow = { label: string; value: string; hint?: string; tone?: "ok" | "warn"; fix?: FixId };
export type FixId = "relay" | "pi" | "polling" | "proto" | "build" | "budget";
/**
 * MA-18: what to do about a failing check, as short steps (instructions only: nothing is set up remotely); the lead's
 * `/fl telegram setup` and the step that checks it.
 */
export function fixFor(id: FixId): { title: string; steps: string[] } {
  const setup = (step: string) => `In the lead's TUI run /fl telegram setup: ${step}.`;
  switch (id) {
    case "relay": return { title: "The relay is unreachable", steps: [
      "Check this phone's connection.",
      setup("step 6 (Mini App URL: the relay's /healthz) and step 8 (Relay auth)"),
      "A 502 from the proxy in front of it is often IPv6 or TLS between the proxy and the relay: check its logs.",
    ] };
    case "pi": return { title: "Pi is offline", steps: [
      "Is the lead running? Pi pushes only while its session publishes.",
      setup("step 9 (Publishing: /fl telegram on) and step 8 (Relay auth: a 401 means the relay's FLOCK_RELAY_SECRET_SHA256 doesn't match this Pi)"),
      "Read-only after a relay redeploy? The lead runs older pi-flock code: update it and /reload the lead.",
    ] };
    case "polling": return { title: "The live stream is down (polling)", steps: [
      "Updates still come every few seconds; the live stream reconnects by itself.",
      setup("step 6 (Mini App URL)"),
      "A proxy in front of the relay must not buffer or compress the stream and must allow over 30 s per response (Traefik: responseTimeout).",
    ] };
    case "proto": return { title: "That Pi runs older pi-flock code", steps: [
      "Update pi-flock there (pi update), then /reload that lead.",
      setup("step 5 (Poller) and step 10 (Other leads) name the sessions still on older code"),
    ] };
    case "build": return { title: "This app isn't the relay's build", steps: [
      "Close the Mini App and open it again: Telegram loads the relay's current build.",
      "Still apart? The relay was redeployed without the web build: redeploy it (docs/miniapp.md#deploy).",
    ] };
    case "budget": return { title: "A budget is (nearly) spent", steps: [
      "Settings › Budget: raise it, or clear it.",
      "The Usage card (a session's Children) shows what costs most.",
    ] };
  }
}
/**
 * Settings › Health, from what already flows: the relay's and the app's builds (different: reload the app), each Pi's
 * pi-flock version and proto (lower than the newest one here: update or /reload that lead), the stream, the last round-trip.
 */
/** MA-15: the chip of a session shown from the cache: when it was cached. */
export const cachedChip = (at: number, now: number) => ({ text: `cached · ${ago(at, now)}`, tone: "cached" as const });
/** MA-15: "opened n s ago" in the header for the first seconds (how old what shows can be, at a glance). */
export const OPENED_HINT_MS = 10_000;
export const openedHint = (openedAt: number, now: number) => (now - openedAt < OPENED_HINT_MS ? `opened ${Math.max(0, Math.floor((now - openedAt) / 1000))} s ago` : undefined);
/** MA-15: the goal for the first render from the cache. */
export const FIRST_RENDER_GOAL_MS = 300;
export function healthView(input: {
  relayVersion?: string; appBuild: string; live: "connecting" | "live" | "polling" | "offline"; reconnects: number;
  roundTrip?: { ms: number; said: string }; sessions: ReadonlyArray<{ title: string; pi?: PiInfo; online?: boolean; budget?: string; loaded?: boolean }>;
  /** MA-15: time to the first render with data (from the cache or live) and to live data, from the app's start. */
  open?: { firstMs?: number; firstFrom?: "cache" | "live"; liveMs?: number };
}): HealthRow[] {
  const newest = input.sessions.reduce<{ title: string; proto: number } | undefined>((best, row) => (row.pi && (!best || row.pi.proto > best.proto) ? { title: row.title, proto: row.pi.proto } : best), undefined);
  const apart = !!input.relayVersion && input.relayVersion !== input.appBuild;
  return [
    { label: "Relay", value: input.relayVersion ?? "unknown (an older relay)" },
    { label: "App", value: input.appBuild, ...(apart ? { hint: "Not the relay's build: reload the app (close and reopen it) to get the current one.", tone: "warn" as const, fix: "build" as const } : {}) },
    { label: "Stream", ...(input.live === "polling" ? { tone: "warn" as const, fix: "polling" as const } : input.live === "offline" ? { tone: "warn" as const, fix: "relay" as const } : {}), value: input.live === "live" ? `live (SSE)${input.reconnects ? ` · ${input.reconnects} reconnect${input.reconnects === 1 ? "" : "s"}` : ""}` : input.live === "polling" ? "polling (the stream is down)" : input.live === "offline" ? "offline" : "connecting…" },
    { label: "Last action", value: input.roundTrip ? `${input.roundTrip.said} · ${input.roundTrip.ms} ms round-trip` : "none yet" },
    ...(input.open ? [((open): HealthRow => {
      const slow = open.firstFrom === "cache" && (open.firstMs ?? 0) > FIRST_RENDER_GOAL_MS;
      return {
        label: "Opened", value: `first render ${open.firstMs !== undefined ? `${Math.round(open.firstMs)} ms (${open.firstFrom ?? "live"})` : "…"} · live ${open.liveMs !== undefined ? `${Math.round(open.liveMs)} ms` : "…"}`,
        ...(slow ? { hint: `Over the ${FIRST_RENDER_GOAL_MS} ms goal for a render from the cache.`, tone: "warn" as const } : {}),
      };
    })(input.open)] : []),
    ...input.sessions.flatMap((row): HealthRow[] => {
      // MA-18: a session's own failing checks, each with its fix.
      const extra: HealthRow[] = [
        ...(row.online === false ? [{ label: `${row.title} · Pi`, value: "offline", tone: "warn" as const, fix: "pi" as const }] : []),
        ...(row.budget ? [{ label: `${row.title} · Budget`, value: row.budget, tone: "warn" as const, fix: "budget" as const }] : []),
      ];
      // rv-63: a session not loaded (Settings fetches only what it needs) says only what its summary knows.
      if (row.loaded === false) return extra;
      if (!row.pi) return [{ label: row.title, value: "unknown (an older pi-flock)", tone: "warn", fix: "proto" }, ...extra];
      const { version, proto, model, contextPct } = row.pi;
      const older = newest && proto < newest.proto;
      return [{
        label: row.title, value: [`pi-flock ${version}`, `proto ${proto}`, ...(model ? [model] : []), ...(contextPct !== undefined ? [`${contextPct}% context`] : [])].join(" · "),
        ...(older ? { hint: `Older than ${newest.title}'s (proto ${newest.proto}): update pi-flock or /reload that lead.`, tone: "warn" as const, fix: "proto" as const } : {}),
      }, ...extra];
    }),
  ];
}

// ── MA-9: Settings › Flock (a session's switches, as its snapshot says) ──

/** rv-54 `current`: a value set in the TUI beyond the app's choices (`now 10 (set in the TUI)`). */
export type FlockSettingRow = { name: SettingName; label: string; kind: "toggle" | "choice"; value?: string; options: readonly string[]; disabled?: string; hint: string; current?: string };
const SETTING_TEXT: Record<SettingName, { label: string; hint: string }> = {
  autospawn: { label: "Autospawn", hint: "Launches skip the approval preview (the app's launch requests still ask)." },
  autoclose: { label: "Autoclose", hint: "A child closes once it reports done." },
  review: { label: "Review gate", hint: "Whether a reviewer checks a child's done work before the lead sees it." },
  rounds: { label: "Review rounds", hint: "Reviews per fix loop; past them a done report goes to the lead unreviewed." },
  emoji: { label: "Emoji", hint: "Emoji and duck puns in the lead's panel, dashboard and cards." },
  telegram: { label: "Telegram publishing", hint: "This session's topic and this app's live view of it." },
};
/** The rows, each with the snapshot's value (undefined: an older Pi doesn't say: shown as unknown, never guessed). */
export function flockSettingsView(snapshot: Pick<Snapshot, "switches" | "accepting">): FlockSettingRow[] {
  const sw = snapshot.switches;
  // rv-54: publishing off (or its last snapshot): read-only, and never an On (no publisher would take it).
  const stopped = takesActions(snapshot) ? undefined : PUBLISHING_OFF;
  const onOff = (on: boolean | undefined) => (on === undefined ? undefined : on ? "on" : "off");
  const needsFlock = sw.flock ? undefined : "flock is off in this session: /fl on in the lead first";
  const value: Record<SettingName, string | undefined> = {
    autospawn: onOff(sw.autospawn), autoclose: onOff(sw.autoclose), review: sw.review, rounds: sw.rounds, emoji: onOff(sw.emoji),
    telegram: sw.telegram === "off" ? "off" : sw.telegram ? "on" : undefined,
  };
  return (Object.keys(SETTING_VALUES) as SettingName[]).map((name) => ({
    name, ...SETTING_TEXT[name], kind: SETTING_VALUES[name].length === 2 && SETTING_VALUES[name][0] === "on" ? "toggle" : "choice",
    value: value[name], options: SETTING_VALUES[name],
    ...(value[name] !== undefined && !(SETTING_VALUES[name] as readonly string[]).includes(value[name]!) ? { current: `now ${value[name]} (set in the TUI)` } : {}),
    ...(stopped ? { disabled: stopped } : needsFlock && (name === "autospawn" || name === "review" || name === "rounds") ? { disabled: needsFlock } : {}),
  }));
}

const SETTING_SAYS: Partial<Record<string, string>> = {
  "autospawn=on": "Launches then skip the approval preview.", "autospawn=off": "Launches then ask for approval.",
  "autoclose=on": "A child then closes once it reports done.", "autoclose=off": "Finished children then stay open.",
  "emoji=on": "Emoji and duck puns in the lead's UI.", "emoji=off": "Plain text in the lead's UI.",
  "telegram=on": "The topic and the app follow this session.",
};
const SETTING_WARNS: Partial<Record<string, string>> = {
  "review=off": "⚠️ Done work reaches the lead unreviewed.",
  "telegram=off": "⚠️ This session stops publishing: the app loses its live updates and actions until /fl telegram on in the lead.",
};
/** The confirm before a change: what, where, what it means; a warning where it costs something; within Telegram's 256. */
export function settingConfirmText(name: SettingName, value: string, session: string): string {
  const key = `${name}=${value}`;
  const tail = [SETTING_SAYS[key], SETTING_WARNS[key]].filter(Boolean).join("\n\n");
  const room = 256 - tail.length - 60;
  const where = session.length > room ? `${session.slice(0, Math.max(8, room) - 1)}…` : session;
  const head = SETTING_VALUES[name].length === 2 && SETTING_VALUES[name][0] === "on" && name !== "telegram"
    ? `Turn ${name} ${value} for ${where}?`
    : name === "telegram" ? `Turn Telegram publishing ${value} for ${where}?` : `Set ${name === "rounds" ? "review rounds" : name} to ${value} for ${where}?`;
  const text = SETTING_WARNS[key] ? `${head}\n\n${tail}` : `${head}${tail ? ` ${tail}` : ""}`;
  return text.length <= 256 ? text : text.slice(0, 256);
}

// ── MA-12: Settings › Notifications (the snapshot's `notify`: what Pi applies, never what was asked) ──

const NOTIFY_TEXT: Record<NotifyKind, { label: string; hint: string; plural: string }> = {
  "child-question": { label: "A child's question", hint: "A child asks you something.", plural: "children's questions" },
  "lead-question": { label: "The lead's question", hint: "The lead asks you something.", plural: "the lead's questions" },
  approval: { label: "Launch approvals", hint: "A launch waits for your yes.", plural: "launch approvals" },
  gate: { label: "Review gate", hint: "Done work waits for review, skip or the lead.", plural: "review-gate decisions" },
  "lead-reply": { label: "The lead's reply", hint: "The lead's answer at the end of a turn. Asked: only to what you sent from Telegram or this app.", plural: "the lead's replies" },
  events: { label: "Flock events", hint: "One line per launch, report, close. The card, this app and /status show them anyway.", plural: "flock events" },
  budget: { label: "Budget warnings", hint: "80 % and 100 % of a daily or weekly budget, once each.", plural: "budget warnings" },
};
export const NOTIFY_MODE_LABEL: Record<NotifyMode, string> = { ring: "🔔 ring", silent: "🔕 silent", asked: "💬 asked", off: "off" };
export type NotifyRow = { type: NotifyKind; label: string; hint: string; mode: NotifyMode; options: Array<{ mode: NotifyMode; label: string; disabled?: string }> };
export type NotifyView = { rows: NotifyRow[]; quiet: QuietHours | null; disabled?: string };
/** The session's notification settings as rows; none from an older Pi (no card). `disabled`: publishing off. */
export function notifyView(snapshot: Pick<Snapshot, "notify" | "accepting" | "switches">): NotifyView | undefined {
  const notify = snapshot.notify;
  if (!notify) return undefined;
  return {
    rows: NOTIFY_KINDS.map((type) => ({
      type, label: NOTIFY_TEXT[type].label, hint: NOTIFY_TEXT[type].hint, mode: notify.kinds[type],
      // TG-10: `asked` is the lead reply's only.
      options: NOTIFY_MODES.filter((mode) => mode !== "asked" || type === ASKED_KIND).map((mode) => ({ mode, label: NOTIFY_MODE_LABEL[mode], ...(mode === "off" && NEVER_OFF.has(type) ? { disabled: `${NEVER_OFF.get(type)}: ring or silent` } : {}) })),
    })),
    quiet: notify.quiet,
    ...(takesActions(snapshot) ? {} : { disabled: PUBLISHING_OFF }),
  };
}
/** The confirm, only when a change turns something off (it stops reaching Telegram); within Telegram's 256. */
export function notifyConfirmText(change: NotifyChange, session: string): string | undefined {
  if ("quiet" in change || change.mode !== "off") return undefined;
  const tail = "The app still shows them; ring or silent brings them back.";
  const room = 256 - tail.length - 60 - NOTIFY_TEXT[change.type].plural.length;
  const where = session.length > room ? `${session.slice(0, Math.max(8, room) - 1)}…` : session;
  return `Stop sending ${NOTIFY_TEXT[change.type].plural} to Telegram for ${where}? ${tail}`;
}
/** Quiet hours to edit: as set, else 22:00–07:30 in the device's zone (UTC when it says none). */
export function quietDraft(quiet: QuietHours | null | undefined, deviceTz: string | undefined): QuietHours {
  return quiet ? { ...quiet } : { start: "22:00", end: "07:30", tz: deviceTz || "UTC" };
}
/** A quiet-hours field as the app has it (an `<input type="time">` or the zone's `<select>`): DOM-free for tests. */
export type QuietInput = { dataset: { quiet?: string; id?: string }; value: string };
/**
 * rv-57: the shown fields follow what they stand for (the draft, else the saved hours): the reconciler keeps a field's
 * live value, so after Cancel (or a change from elsewhere) one would still show what was typed. The focused one is left
 * alone (never under the user's fingers). The fields set.
 */
export function syncQuietInputs(inputs: Iterable<QuietInput>, shownFor: (id: string) => QuietHours | null | undefined, focused: unknown): QuietInput[] {
  const changed: QuietInput[] = [];
  for (const input of inputs) {
    const field = input.dataset.quiet as keyof QuietHours | undefined;
    const shown = input.dataset.id ? shownFor(input.dataset.id) : undefined;
    if (!shown || !field || !(field in shown) || input === focused || input.value === shown[field]) continue;
    input.value = shown[field];
    changed.push(input);
  }
  return changed;
}
/** What was asked, for the pending line: `events off`, `quiet hours 22:00–07:30`, `quiet hours off`. */
export const notifySaid = (change: NotifyChange) => ("quiet" in change ? `quiet hours ${change.quiet ? `${change.quiet.start}–${change.quiet.end}` : "off"}` : `${change.type} ${change.mode}`);

// ── MA-14: cost and usage (the snapshot's `cost`: Pi's own accounting) ──

/**
 * Dollars as the app shows them: cents, `<$0.01` for less, `unknown` when nothing was priced, `≥ $x` when some usage had
 * no price (`unpriced`: the amount is a floor).
 */
export function formatUsd(value: number, unpriced = false): string {
  if (unpriced && value === 0) return "unknown";
  if (value > 0 && value < 0.005) return "<$0.01";
  const text = `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return unpriced ? `≥ ${text}` : text;
}
export type UsageRow = { name: string; today: string; week: string; pct: number; lead?: true };
export type UsageView = { today: string; week: string; rows: UsageRow[]; note?: string; contextPct?: number };
/** The Usage card: today and this week, the lead and its children by cost (a bar each, relative to the costliest). */
export function usageView(cost: SnapshotCost | undefined): UsageView | undefined {
  if (!cost) return undefined;
  const rows = [{ name: "Lead", ...cost.lead, lead: true as const }, ...cost.children];
  const max = Math.max(0, ...rows.map((row) => row.week));
  return {
    // rv-60: each period its own unpriced flag (yesterday's unpriced turn doesn't make today unknown).
    today: formatUsd(cost.total.today, !!cost.total.unpricedToday), week: formatUsd(cost.total.week, !!cost.total.unpriced),
    rows: rows.map((row) => ({
      name: row.name, today: formatUsd(row.today, !!row.unpricedToday), week: formatUsd(row.week, !!row.unpriced), pct: max ? Math.round((row.week / max) * 100) : 0,
      ...("lead" in row && row.lead ? { lead: true as const } : {}),
    })),
    ...(cost.total.unpriced ? { note: "Some turns used a model with no price in Pi: counted as unknown, never guessed." } : {}),
    ...(cost.lead.contextPct !== undefined ? { contextPct: cost.lead.contextPct } : {}),
  };
}
/** The budget banner: 80 % warns, 100 % is over. */
export function budgetBanner(cost: SnapshotCost | undefined): { tone: "warn" | "over"; text: string } | undefined {
  const alert = cost?.alert;
  if (!alert) return undefined;
  const when = alert.period === "daily" ? "today's" : "this week's";
  return alert.level === 100
    ? { tone: "over", text: `🛑 Over ${when} budget: ${formatUsd(alert.spent)} of ${formatUsd(alert.limit)}` }
    : { tone: "warn", text: `⚠️ 80 % of ${when} budget: ${formatUsd(alert.spent)} of ${formatUsd(alert.limit)}` };
}
/** Settings › Budget: the limits as Pi applies them, as the fields show them (empty: none). */
export const budgetView = (cost: SnapshotCost | undefined) => ({ daily: cost?.budget?.daily !== undefined ? String(cost.budget.daily) : "", weekly: cost?.budget?.weekly !== undefined ? String(cost.budget.weekly) : "" });

// ── MA-16: worktrees and branches (the snapshot's `worktrees`; pruned by the lead on request) ──

export type WorktreeView = {
  groups: Array<{ repo: string; rows: Array<{ key: string; path: string; branch: string; child?: string; chips: string[]; prunable: boolean; reason?: string }> }>;
  prunable: number;
};
/** Grouped by repo (as listed), each with its state as chips and, kept, why; undefined from an older Pi (no screen). */
export function worktreesView(snapshot: Pick<Snapshot, "worktrees">): WorktreeView | undefined {
  const rows = snapshot.worktrees;
  if (!rows) return undefined;
  const groups: WorktreeView["groups"] = [];
  for (const row of rows) {
    let group = groups.find((item) => item.repo === row.repo);
    if (!group) groups.push((group = { repo: row.repo, rows: [] }));
    group.rows.push({
      key: row.key, path: row.path, branch: row.branch, ...(row.child ? { child: row.child } : {}),
      chips: [row.merged ? "merged" : "not merged", row.clean ? "clean" : "dirty", ...(row.prunable ? ["prunable"] : [])], prunable: row.prunable, ...(row.reason ? { reason: row.reason } : {}),
    });
  }
  return { groups, prunable: rows.filter((row) => row.prunable).length };
}
/** The prune confirm: how many, which (as many as fit), and that it deletes; within Telegram's 256. */
export function pruneConfirmText(rows: ReadonlyArray<{ path: string; branch: string }>, session: string): string {
  const head = `Prune ${rows.length} worktree${rows.length === 1 ? "" : "s"} in ${session.length > 60 ? `${session.slice(0, 59)}…` : session}?`;
  const tail = "Each worktree and its branch are deleted (never forced); any that changed since is skipped.";
  let list = "";
  for (const [i, row] of rows.entries()) {
    const next = `${list ? `${list}, ` : ""}${row.path} (${row.branch})`;
    const more = rows.length - i - 1;
    if ([...`${head} ${next}${more ? ` +${more} more` : ""}\n\n${tail}`].length > 256) {
      list = `${list}${list ? " " : ""}+${rows.length - i} more`;
      break;
    }
    list = next;
  }
  const text = `${head} ${list}\n\n${tail}`;
  return [...text].length <= 256 ? text : `${head}\n\n${tail}`;
}
/**
 * A prune's follow-up, from Pi's receipt only (rv-62: a worktree missing from the list proves nothing: the list is
 * capped, and a repo git can't read drops out): all removed, some (and why the others stayed), or none.
 */
export const PRUNE_TRACK_KEEP_MS = 30 * 60_000;
export class PruneTracks {
  private readonly bySession = new Map<string, Array<{ key: string; keys: string[]; at: number; id?: string }>>();
  add(sessionId: string, track: { key: string; keys: string[]; at: number }): void {
    this.bySession.set(sessionId, [...(this.bySession.get(sessionId) ?? []).filter((item) => item.key !== track.key && track.at - item.at < PRUNE_TRACK_KEEP_MS), track]);
  }
  /** The action's id, once it is sent: its receipt names it. */
  result(key: string, id: string): void {
    for (const tracks of this.bySession.values()) for (const track of tracks) if (track.key === key) track.id = id;
  }
  rows(sessionId: string, snapshot: Pick<Snapshot, "prunes"> | undefined, now: number): Array<{ key: string; keys: string[]; follow?: string; tone?: "ok" | "partial" | "none" }> {
    return (this.bySession.get(sessionId) ?? []).filter((track) => now - track.at < PRUNE_TRACK_KEEP_MS).map((track) => {
      const receipt = track.id ? snapshot?.prunes?.find((item) => item.id === track.id) : undefined;
      if (!receipt) return { key: track.key, keys: track.keys };
      const removed = receipt.removed.length;
      const kept = receipt.skipped.map((item) => `${item.name || "a worktree"}: ${item.reason}`).join("; ");
      if (removed === track.keys.length && !receipt.skipped.length) return { key: track.key, keys: track.keys, follow: `pruned ✓ ${receipt.removed.map((item) => item.name).join(", ")}`, tone: "ok" as const };
      if (removed) return { key: track.key, keys: track.keys, follow: `pruned ${removed} of ${track.keys.length} · skipped ${kept}`, tone: "partial" as const };
      return { key: track.key, keys: track.keys, follow: `nothing pruned · ${kept}`, tone: "none" as const };
    });
  }
}

// ── MA-10: the goal's controls (the snapshot's goal; changed through the lead's /fl goal) ──

export type GoalControls = {
  /** Per check: what a tap does (`accept` an open one, `reject` an accepted one); none on a complete goal. */
  checks: Array<{ index: number; text: string; accepted: boolean; op?: "accept" | "reject" }>;
  pause?: "pause" | "resume"; complete: boolean;
  /** Why nothing can be done now (offline, no relay, publishing off). */
  blocked?: string;
};
export function goalControls(snapshot: Pick<Snapshot, "goal">, blocked: string | undefined): GoalControls | undefined {
  const goal = snapshot.goal;
  if (!goal) return undefined;
  const open = goal.status !== "complete";
  return {
    checks: goal.checks.map((check, index) => ({ index, text: check.text, accepted: check.accepted, ...(open ? { op: check.accepted ? "reject" as const : "accept" as const } : {}) })),
    ...(open ? { pause: goal.status === "paused" ? "resume" as const : "pause" as const } : {}),
    complete: open,
    ...(blocked ? { blocked } : {}),
  };
}
/** Complete's confirm: how many checks are still open (the TUI lets it close all the same), and that it counts as you. */
export function goalConfirmText(goal: NonNullable<Snapshot["goal"]>, session: string): string {
  const open = goal.checks.filter((check) => !check.accepted).length;
  const total = goal.checks.length;
  const state = !total ? "It has no checks." : open ? `${open} of ${total} check${total === 1 ? "" : "s"} ${open === 1 ? "isn't" : "aren't"} accepted yet.` : `Its ${total} check${total === 1 ? " is" : "s are"} accepted.`;
  const tail = ` ${state} Only you close a goal: this counts as you.`;
  const room = 256 - tail.length - "Complete the goal of ?".length;
  const where = session.length > room ? `${session.slice(0, Math.max(8, room) - 1)}…` : session;
  return `Complete the goal of ${where}?${tail}`;
}

/** rv-55: a goal action as the app sends it: the revision it was seen at; an accept or reject also the check's text (its first 80). */
export function goalBody(goal: NonNullable<Snapshot["goal"]>, op: GoalOp, check?: number): { kind: "goal"; op: GoalOp; rev: string; check?: number; checkText?: string } {
  return { kind: "goal", op, rev: goal.rev ?? "", ...(check !== undefined ? { check, checkText: (goal.checks[check]?.text ?? "").slice(0, 80) } : {}) };
}

// ── MA-11: live activity and Peek ──

/** `42 s`, `3 min`, `2 h`: how long, short (the activity line's clock). */
export function shortSpan(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec} s`;
  if (sec < 3600) return `${Math.floor(sec / 60)} min`;
  return `${Math.floor(sec / 3600)} h`;
}
/** A child's activity as a line: `Running bash · 42 s`, `Writing · <its words>`, `idle · 3 min`; the time counted here. */
export function activityLine(activity: ChildActivity | undefined, now: number): { text: string; since?: number; elapsed?: string } | undefined {
  if (!activity) return undefined;
  const text = activity.tool ? `Running ${activity.tool}` : activity.line ? `Writing · ${activity.line}` : "idle";
  return { text, ...(activity.since ? { since: activity.since, elapsed: shortSpan(now - activity.since) } : {}) };
}

type PeekShown = { lines: string[]; captured: string; truncated: boolean; banner: string };
export type PeekView = { state: "loading" } | { state: "error"; text: string } | ({ state: "shown" } & PeekShown) | ({ state: "expired"; note: string } & PeekShown);
/**
 * The Peek view: loading, why it failed, or the pane with when it was captured and the warning that stays. rv-56: a
 * capture that expired while shown stays, marked: only a tap captures again.
 */
export function peekView(artifact: PaneArtifact | undefined, error: string | undefined, now: number, expired?: PaneArtifact): PeekView {
  if (error) return { state: "error", text: error };
  const pane = artifact ?? expired;
  if (!pane) return { state: "loading" };
  const shown = { lines: pane.lines, captured: `captured ${shortSpan(now - pane.at)} ago`, truncated: !!pane.truncated, banner: "May contain sensitive output: redacted, not stored." };
  return artifact ? { state: "shown", ...shown } : { state: "expired", ...shown, note: "expired: tap Refresh" };
}
