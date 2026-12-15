/**
 * MA-17: search, in the app only (docs/miniapp.md#search-and-filters-ma-17): over what it has loaded (the session
 * list, its snapshots, cached ones marked read-only), never a new request. Case- and diacritics-insensitive substring
 * matches, highlighted on the original text (segments: the app draws them as text nodes); an index kept per session,
 * rebuilt only when its snapshot changed. DOM-free (test/miniapp-search.test.ts).
 */
import type { SessionSummary, Snapshot } from "../shared/snapshot.ts";
import type { Focus, Route } from "./model.ts";
import { remoteTitle } from "./model.ts";

/** Lower case, without diacritics (é → e, Č → c). */
export const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Every match of `query` in `text`, as segments of the original text (accents and case as they were). */
export function highlight(text: string, query: string): Array<{ text: string; hit: boolean }> {
  const needle = fold(query.trim());
  if (!needle) return [{ text, hit: false }];
  // The folded text, each of its characters mapped back to where it starts and ends in the original.
  let folded = "";
  const starts: number[] = [];
  const ends: number[] = [];
  let i = 0;
  let last = -1;
  for (const point of text) {
    const end = i + point.length;
    const part = fold(point);
    if (part) {
      last = folded.length;
      // By UTF-16 unit, as indexOf counts (an emoji is two).
      for (let k = 0; k < part.length; k++) {
        folded += part[k];
        starts.push(i);
        ends.push(end);
      }
    } else if (last >= 0) for (let k = last; k < folded.length; k++) ends[k] = end; // a mark joins the character before it
    i = end;
  }
  const out: Array<{ text: string; hit: boolean }> = [];
  let at = 0;
  for (let found = folded.indexOf(needle); found >= 0; found = folded.indexOf(needle, found + needle.length)) {
    const from = starts[found];
    const to = ends[found + needle.length - 1];
    if (from > at) out.push({ text: text.slice(at, from), hit: false });
    out.push({ text: text.slice(from, to), hit: true });
    at = to;
  }
  if (at < text.length) out.push({ text: text.slice(at), hit: false });
  return out.length ? out : [{ text, hit: false }];
}

export type SearchKind = "sessions" | "children" | "needs" | "feed" | "remote";
export const SEARCH_GROUPS: ReadonlyArray<{ kind: SearchKind; label: string }> = [
  { kind: "sessions", label: "Sessions" }, { kind: "children", label: "Children" }, { kind: "needs", label: "Needs you" }, { kind: "feed", label: "Feed" }, { kind: "remote", label: "Remote actions" },
];
/** Where a tap goes: a route, and (a needs-you card) the MA-3 focus that lands on it. */
export type SearchTarget = { route: Route; focus?: Extract<Focus, { kind: "card" }> };
export type SearchResult = { key: string; title: string; sub?: string; session: string; sessionId: string; at: number; cached: boolean; target: SearchTarget };
export type SearchGroup = { kind: SearchKind; label: string; total: number; results: SearchResult[] };
type Doc = SearchResult & { kind: SearchKind; haystack: string; head: string };
export const SEARCH_PER_GROUP = 8;

/** Searchable rows, per session, rebuilt only when that session's snapshot (or title, or cache state) changed. */
export class SearchIndex {
  private readonly sessions = new Map<string, { snapshot?: Snapshot; title: string; cached: boolean; docs: Doc[] }>();
  /** Sessions indexed so far (tests: an unchanged one isn't again). */
  builds = 0;

  update(rows: ReadonlyArray<{ summary: SessionSummary; snapshot?: Snapshot; cached?: boolean }>): void {
    const seen = new Set<string>();
    for (const { summary, snapshot, cached = false } of rows) {
      seen.add(summary.sessionId);
      const known = this.sessions.get(summary.sessionId);
      if (known && known.snapshot === snapshot && known.title === summary.title && known.cached === cached) continue;
      this.sessions.set(summary.sessionId, { snapshot, title: summary.title, cached, docs: docsOf(summary, snapshot, cached) });
      this.builds++;
    }
    for (const id of [...this.sessions.keys()]) if (!seen.has(id)) this.sessions.delete(id);
  }

  query(text: string, perGroup = SEARCH_PER_GROUP): SearchGroup[] {
    const needle = fold(text.trim());
    if (!needle) return [];
    const hits = new Map<SearchKind, Doc[]>();
    for (const { docs } of this.sessions.values()) for (const doc of docs) if (doc.haystack.includes(needle)) (hits.get(doc.kind) ?? hits.set(doc.kind, []).get(doc.kind)!).push(doc);
    return SEARCH_GROUPS.flatMap(({ kind, label }) => {
      const found = hits.get(kind);
      if (!found?.length) return [];
      // A title that starts with it first, then the newest.
      found.sort((a, b) => Number(b.head.startsWith(needle)) - Number(a.head.startsWith(needle)) || b.at - a.at);
      return [{ kind, label, total: found.length, results: found.slice(0, perGroup).map(({ kind: _kind, haystack: _haystack, head: _head, ...result }) => result) }];
    });
  }
}

function docsOf(summary: SessionSummary, snapshot: Snapshot | undefined, cached: boolean): Doc[] {
  const sessionId = summary.sessionId;
  const session = summary.title;
  const base = { session, sessionId, cached };
  const doc = (kind: SearchKind, key: string, title: string, fields: Array<string | undefined>, at: number, target: SearchTarget, sub?: string): Doc =>
    ({ ...base, kind, key: `${kind}:${sessionId}:${key}`, title, ...(sub ? { sub } : {}), at, target, head: fold(title), haystack: fold([title, ...fields].filter(Boolean).join("\n")) });
  const docs: Doc[] = [doc("sessions", "", session, [snapshot?.cwd], summary.updatedAt, { route: { view: "session", id: sessionId, seg: "children", auto: true } }, snapshot?.cwd)];
  if (!snapshot) return docs;
  for (const child of snapshot.children) {
    docs.push(doc("children", child.name, child.name, [child.label, child.profile, child.branch, ...child.questions.map((question) => question.text)], snapshot.updatedAt,
      { route: { view: "child", id: sessionId, child: child.name } }, child.label));
  }
  snapshot.needsYou.forEach((item, i) => {
    const ref = item.action?.ref;
    docs.push(doc("needs", ref ?? `${item.kind}-${i}`, item.text, [item.child, ...(item.action?.choices ?? [])], item.since ?? snapshot.updatedAt,
      ref ? { route: { view: "tabs", tab: "needs" }, focus: { kind: "card", sessionId, ref } } : { route: { view: "session", id: sessionId, seg: "children" } }, item.child));
  });
  snapshot.feed.forEach((item, i) => {
    const target: SearchTarget = item.kind === "report" && item.child
      ? { route: { view: "report", id: sessionId, child: item.child, at: item.at } }
      : { route: { view: "session", id: sessionId, seg: "feed", ...(item.child ? { feedChild: item.child } : {}) } };
    docs.push(doc("feed", `${item.at}:${i}`, item.text, [item.child, item.kind], item.at, target, item.child));
  });
  (snapshot.remote ?? []).forEach((entry, i) => {
    docs.push(doc("remote", `${entry.at}:${i}`, remoteTitle(entry), [entry.message, entry.excerpt, entry.surface, entry.result], entry.at, { route: { view: "remote" } }, `${entry.surface === "miniapp" ? "📲 Mini App" : "✈️ Telegram"} · ${entry.result}`));
  });
  return docs;
}
