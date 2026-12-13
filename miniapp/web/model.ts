import { CHILD_STATES, type ChildState, type FeedItem, type SessionSummary, type Snapshot, type SnapshotChild, type Tone } from "../shared/snapshot.ts";

/**
 * TG-7: the Mini App's view-model: what each view shows, from the relay's data, with no DOM (test/miniapp-web.test.ts).
 * app.ts renders it.
 */

export type Route = { view: "sessions" } | { view: "session"; id: string; tab: "children" | "feed"; feedChild?: string } | { view: "child"; id: string; child: string };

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

/** rv-40: whose goal checks the user opened; a live refresh redraws the view and must not close them. */
const openGoals = new Set<string>();
export const goalOpen = (sessionId: string) => openGoals.has(sessionId);
export const setGoalOpen = (sessionId: string, open: boolean) => void (open ? openGoals.add(sessionId) : openGoals.delete(sessionId));

export type SessionView = {
  title: string; cwd: string; online: boolean; updated: string;
  goal?: { objective: string; status: string; done: number; total: number; checks: Array<{ text: string; accepted: boolean }>; open: boolean };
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
    ...(goal ? { goal: { objective: goal.objective, status: goal.status, done: goal.checks.filter((check) => check.accepted).length, total: goal.checks.length, checks: goal.checks, open: goalOpen(snapshot.sessionId) } } : {}),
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

/** Haptics: something new waits on you (more than before, or a different set). */
export function needsYouGrew(before: readonly { text: string }[] | undefined, after: readonly { text: string }[]): boolean {
  if (!before) return false;
  const known = new Set(before.map((item) => item.text));
  return after.some((item) => !known.has(item.text));
}

/** Where the app opens: `?session=<id>` (the card's button) or a `s_<id>` start param, over the session list. */
export function startRoutes(search: string, startParam?: string): Route[] {
  const id = new URLSearchParams(search).get("session") ?? (startParam?.startsWith("s_") ? startParam.slice(2) : undefined);
  return id ? [{ view: "sessions" }, { view: "session", id, tab: "children" }] : [{ view: "sessions" }];
}
