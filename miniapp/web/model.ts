import { ACTION_TEXT_MAX, CHILD_STATES, type ActionStatus, type ChildState, type FeedItem, type NeedsYou, type NeedsYouAction, type SessionSummary, type Snapshot, type SnapshotChild, type Tone } from "../shared/snapshot.ts";

/**
 * TG-7: the Mini App's view-model: what each view shows, from the relay's data, with no DOM (test/miniapp-web.test.ts).
 * app.ts renders it.
 */

/** M2: the bottom tabs. */
export type Tab = "needs" | "sessions" | "feed";
export const TABS: readonly Tab[] = ["needs", "sessions", "feed"];
/** A session screen's segments. */
export type Segment = "children" | "goal" | "feed";
export type Route =
  | { view: "tabs"; tab: Tab; feedSession?: string }
  | { view: "session"; id: string; seg: Segment; feedChild?: string }
  | { view: "child"; id: string; child: string };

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

export type SessionCard = { id: string; title: string; online: boolean; needsYou: number; updated: string; counts: Array<{ emoji: string; n: number; label: string }> };

/** Sessions that need you first, then online ones, then the newest. */
export function sessionCards(list: SessionSummary[], now: number): SessionCard[] {
  return [...list]
    .sort((a, b) => Number(b.needsYou > 0) - Number(a.needsYou > 0) || Number(b.online) - Number(a.online) || b.updatedAt - a.updatedAt)
    .map((row) => ({
      id: row.sessionId,
      title: row.title,
      online: row.online,
      needsYou: row.needsYou,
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
};

export function childRow(child: SnapshotChild): ChildRow {
  const review = child.reviews.at(-1);
  return {
    name: child.name, ...stateOf(child.state), label: child.label, profile: child.profile, elapsedSec: child.elapsedSec,
    questions: child.questions.length, toUser: child.questions.some((question) => question.toUser),
    ...(review ? { review: reviewChip(review) } : {}),
    ...(child.branch || child.commit ? { ref: `${child.branch ?? ""}${child.commit ? `@${child.commit.slice(0, 7)}` : ""}` } : {}),
    ...(child.order ? { order: humanId(child.order) } : {}),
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

export type FeedRow = { at: string; child?: string; kind: string; icon: string; text: string };
const FEED_ICON: Record<string, string> = {
  report: "📨", result: "📦", review: "🦉", gate: "🙋", question: "❓", answer: "💬", order: "📝", info: "💡", status: "🔄", undelivered: "🚧", takeover: "🔁", close: "🏁", note: "📌", error: "🍳",
};

/** Newest first; `child`: only its events. */
export function feedRows(feed: FeedItem[], now: number, child?: string): FeedRow[] {
  return feed.filter((item) => !child || item.child === child).slice().reverse()
    .map((item) => ({ at: clock(item.at, now), ...(item.child ? { child: item.child } : {}), kind: item.kind, icon: FEED_ICON[item.kind] ?? "•", text: item.text }));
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
  const id = new URLSearchParams(search).get("session") ?? (startParam?.startsWith("s_") ? startParam.slice(2) : undefined);
  return id ? [{ view: "tabs", tab: "sessions" }, { view: "session", id, seg: "children" }] : [{ view: "tabs", tab: "sessions" }];
}

// ── M2: tabs, needs-you cards, actions, compose ──

/** What the app remembers between opens (CloudStorage): the last tab and session. */
export type Remembered = { tab?: Tab; session?: string };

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
  return session ? [{ view: "tabs", tab }, { view: "session", id: session, seg: "children" }] : [{ view: "tabs", tab }];
}

const NEEDS_LABEL: Record<NeedsYou["kind"], { icon: string; label: string }> = {
  question: { icon: "❓", label: "Question" }, approval: { icon: "🛂", label: "Launch approval" }, review: { icon: "🙋", label: "Review decision" }, lead: { icon: "👔", label: "The lead asks" },
};

/** One needs-you card: `key` is stable across refreshes (session and ref), `action` absent when only the laptop can settle it. */
export type NeedsCard = {
  key: string; sessionId: string; session: string; online: boolean; icon: string; label: string; child?: string; text: string;
  waited?: string; since?: number; action?: NeedsYouAction; disabled?: string;
};

/** Why acting is off right now (both are explained on the card or the compose bar), or undefined. */
export function actBlocked(online: boolean, network: boolean): string | undefined {
  if (!network) return "No connection to the relay: actions are off until it's back.";
  if (!online) return "Pi is offline: actions are off until the session is back.";
  return undefined;
}

/** Every needs-you item of every session, oldest waiting first; offline sessions' items are listed but can't be acted on. */
export function needsCards(sessions: ReadonlyArray<{ summary: SessionSummary; snapshot?: Snapshot }>, now: number, network = true): NeedsCard[] {
  const cards = sessions.flatMap(({ summary, snapshot }) => (snapshot?.needsYou ?? []).map((item, i) => {
    const { icon, label } = NEEDS_LABEL[item.kind] ?? { icon: "🙋", label: "Needs you" };
    const blocked = item.action ? actBlocked(summary.online, network) : undefined;
    return {
      key: `${summary.sessionId}:${item.action?.ref ?? `${item.kind}-${i}`}`, sessionId: summary.sessionId, session: summary.title, online: summary.online, icon, label,
      // A dialog's text opens with its own emoji (`🛂 Launch …`); the card shows the kind's already.
      ...(item.child ? { child: item.child } : {}), text: item.text.replace(/^(?:\p{Extended_Pictographic}|\uFE0F|\u200D)+\s*/u, ""),
      ...(item.since ? { since: item.since, waited: ago(item.since, now).replace(/ ago$/, "") } : {}),
      ...(item.action ? { action: item.action } : {}), ...(blocked ? { disabled: blocked } : {}),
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
  const order: Record<Pending["status"], number> = { sending: 0, queued: 1, picked: 2, done: 3, already: 3, rejected: 3, error: 3, expired: 3, failed: 3, unknown: 3 };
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
export type ComposeTarget = { kind: "steer" } | { kind: "order"; child: string } | { kind: "answer"; ref: string; prompt: string };
export type ComposeView = { title: string; label: string; placeholder: string; canSend: boolean; reason?: string; count: string; over: boolean };

/** The compose sheet: its title and button by target (steer vs new turn from `busy`), and whether it may send. */
export function composeView(target: ComposeTarget, text: string, { busy, online, network }: { busy?: boolean; online: boolean; network: boolean }): ComposeView {
  const trimmed = text.trim();
  const over = text.length > ACTION_TEXT_MAX;
  const reason = actBlocked(online, network) ?? (over ? `At most ${ACTION_TEXT_MAX} characters.` : undefined);
  const base = { canSend: !reason && trimmed.length > 0, ...(reason ? { reason } : {}), count: `${text.length}/${ACTION_TEXT_MAX}`, over };
  if (target.kind === "order") return { title: `Order ${target.child}`, label: "Send order", placeholder: `What should ${target.child} do next?`, ...base };
  if (target.kind === "answer") return { title: "Your answer", label: "Send answer", placeholder: "Type your answer", ...base };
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
