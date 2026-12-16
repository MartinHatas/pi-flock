/**
 * MA-17: the Feed's, Children's and Remote actions' filters, and the saved ones (docs/miniapp.md#search-and-filters-ma-17).
 * DOM-free (test/miniapp-search.test.ts). Saved filters live in synced.ts's store under the chips' rules: nothing goes
 * to Telegram before it has been read, "this device only" when the read fails.
 */
import type { FeedItem, Snapshot, SnapshotChild } from "../shared/snapshot.ts";
import { CHILD_STATES } from "../shared/snapshot.ts";
import { SyncedStore, type CloudLike, type LocalLike, type SyncedCodec } from "./synced.ts";

export type TimeWindow = "1h" | "today" | "week";
export const TIME_WINDOWS: ReadonlyArray<{ value: TimeWindow; label: string }> = [{ value: "1h", label: "1 h" }, { value: "today", label: "Today" }, { value: "week", label: "Week" }];
/** Where a window starts: an hour ago, local midnight, a week ago. */
export function timeStart(window: TimeWindow, now: number): number {
  if (window === "1h") return now - 3_600_000;
  if (window === "week") return now - 7 * 86_400_000;
  const day = new Date(now);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
}

export type FeedKind = "reports" | "reviews" | "questions" | "remote" | "notes";
export const FEED_KINDS: ReadonlyArray<{ value: FeedKind; label: string }> = [
  { value: "reports", label: "Reports" }, { value: "reviews", label: "Reviews" }, { value: "questions", label: "Questions" }, { value: "remote", label: "Remote" }, { value: "notes", label: "Notes" },
];
/** A Feed line's group: reports (and results), reviews (and gate decisions), questions (and answers), remote actions, the rest notes. */
export function feedKind(kind: string): FeedKind {
  if (kind === "report" || kind === "result") return "reports";
  if (kind === "review" || kind === "gate") return "reviews";
  if (kind === "question" || kind === "answer") return "questions";
  if (kind === "remote") return "remote";
  return "notes";
}
/** `child`: a session's Feed; `session`: the Feed tab's (MA-1's own filters, kept). */
export type FeedFilter = { child?: string; session?: string; kinds?: FeedKind[]; time?: TimeWindow };
export function filterFeed<T extends Pick<FeedItem, "at" | "kind" | "child">>(items: readonly T[], filter: FeedFilter, now: number): T[] {
  const since = filter.time ? timeStart(filter.time, now) : -Infinity;
  return items.filter((item) => (!filter.child || item.child === filter.child) && (!filter.kinds?.length || filter.kinds.includes(feedKind(item.kind))) && item.at >= since);
}

export type ChildGroup = "working" | "needs" | "ready" | "failed" | "closed";
export const CHILD_GROUPS: ReadonlyArray<{ value: ChildGroup; label: string }> = [
  { value: "working", label: "Working" }, { value: "needs", label: "Needs you" }, { value: "ready", label: "Ready" }, { value: "failed", label: "Failed" }, { value: "closed", label: "Closed" },
];
export type ChildFilter = { states?: ChildGroup[]; unread?: true };
/** A running child's group (none: reported, waiting and the like show unfiltered only). */
export function childGroup(child: Pick<SnapshotChild, "state" | "questions">): ChildGroup | undefined {
  const tone = CHILD_STATES[child.state]?.tone;
  if (tone === "question" || tone === "approval" || child.questions.some((question) => question.toUser)) return "needs";
  if (tone === "working") return "working";
  if (tone === "done") return "ready";
  if (tone === "failed" || tone === "interrupted") return "failed";
  return undefined;
}
export function filterChildren<T extends Pick<SnapshotChild, "state" | "questions" | "unread">>(children: readonly T[], filter: ChildFilter): T[] {
  return children.filter((child) => (!filter.states?.length || filter.states.includes(childGroup(child) as ChildGroup)) && (!filter.unread || child.unread === true));
}
/** Closed children (the "closed" filter): a close in the Feed of one no longer running, newest first. */
export function closedChildren(snapshot: Pick<Snapshot, "children" | "feed">): Array<{ name: string; at: number }> {
  const running = new Set(snapshot.children.map((child) => child.name));
  const closed = new Map<string, number>();
  for (const item of snapshot.feed) if (item.kind === "close" && item.child && !running.has(item.child)) closed.set(item.child, Math.max(closed.get(item.child) ?? 0, item.at));
  return [...closed].map(([name, at]) => ({ name, at })).sort((a, b) => b.at - a.at);
}

/** How many chips are on: each child, session, kind, window, state and unread one. */
export const activeCount = (filter: FeedFilter & ChildFilter) =>
  (filter.child ? 1 : 0) + (filter.session ? 1 : 0) + (filter.kinds?.length ?? 0) + (filter.time ? 1 : 0) + (filter.states?.length ?? 0) + (filter.unread ? 1 : 0);

export type SavedFilter = { id: string; name: string; scope: "feed" | "children"; filter: FeedFilter | ChildFilter };
export const FILTERS_MAX = 10;
export const FILTER_NAME_MAX = 32;
export const FILTERS_KEY = "flock_filters";
type SavedSet = { v: 1; savedAt: number; items: SavedFilter[] };
const valid = (item: SavedFilter) => typeof item?.id === "string" && typeof item.name === "string" && item.name.trim().length > 0 && item.name.length <= FILTER_NAME_MAX && (item.scope === "feed" || item.scope === "children") && typeof item.filter === "object" && item.filter !== null;
const codec: SyncedCodec<SavedSet> = {
  encode: (entry) => JSON.stringify({ v: 1, savedAt: entry.savedAt, items: entry.value?.items ?? [] }),
  decode: (raw) => {
    try {
      const value = JSON.parse(raw) as Partial<SavedSet>;
      if (value.v !== 1 || typeof value.savedAt !== "number" || !Array.isArray(value.items)) return undefined;
      return { savedAt: value.savedAt, value: { v: 1, savedAt: value.savedAt, items: value.items.filter(valid).slice(-FILTERS_MAX) } };
    } catch {
      return undefined;
    }
  },
};

/** The saved filters (≤ FILTERS_MAX, the newest kept), synced like the quick actions. */
export class FilterStore {
  private readonly store: SyncedStore<SavedSet>;
  private readonly now: () => number;
  constructor(o: { cloud?: CloudLike; local?: LocalLike; now: () => number; changed: () => void; readTimeoutMs?: number }) {
    this.store = new SyncedStore({ ...o, codec });
    this.now = o.now;
  }
  list(scope?: SavedFilter["scope"]): SavedFilter[] {
    const items = this.store.get(FILTERS_KEY)?.items ?? [];
    return scope ? items.filter((item) => item.scope === scope) : items;
  }
  ready(): boolean {
    return this.store.ready(FILTERS_KEY);
  }
  stuck(): boolean {
    return this.store.stuck(FILTERS_KEY);
  }
  note(): string | undefined {
    return this.store.note(FILTERS_KEY);
  }
  useDeviceOnly(): void {
    this.store.useDeviceOnly(FILTERS_KEY);
  }
  retry(): void {
    this.store.retry(FILTERS_KEY);
  }
  /** Saved (replacing one of the same id); false: refused (no name, or Telegram's storage not read yet on a fresh device). */
  save(item: SavedFilter): boolean {
    if (!valid({ ...item, name: item.name.trim() })) return false;
    const items = [...this.list().filter((saved) => saved.id !== item.id), { ...item, name: item.name.trim() }].slice(-FILTERS_MAX);
    return this.store.set(FILTERS_KEY, { v: 1, savedAt: this.now(), items });
  }
  remove(id: string): boolean {
    return this.store.set(FILTERS_KEY, { v: 1, savedAt: this.now(), items: this.list().filter((item) => item.id !== id) });
  }
}
