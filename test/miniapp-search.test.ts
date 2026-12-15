// MA-17: search and filters, client-side only. Matching (case, diacritics, substring) with highlight segments; a
// global search over loaded data grouped as Sessions / Children / Needs you / Feed / Remote actions with navigation
// targets; the Feed (child, kind, time), Children (state, unread) and Remote (time) filters and their combinations;
// saved filters (≤ 10) under SyncedStore's rules; an incremental index within a frame for 20 sessions × 200 Feed items.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SessionSummary, Snapshot } from "../miniapp/shared/snapshot.ts";
import { fold, highlight, SearchIndex } from "../miniapp/web/search.ts";
import { activeCount, closedChildren, filterChildren, filterFeed, FilterStore, FILTERS_MAX, timeStart, type SavedFilter } from "../miniapp/web/filters.ts";
import { remoteGroups } from "../miniapp/web/model.ts";
import { snapshot as fixtureSnapshot, T0 } from "./miniapp-fixtures.ts";

const summary = (id: string, title = `T ${id}`, over: Partial<SessionSummary> = {}) => ({ sessionId: id, title, updatedAt: T0, online: true, needsYou: 0, counts: { children: 0, working: 0, asking: 0, reported: 0, done: 0, failed: 0 }, ...over }) as SessionSummary;
const child = (name: string, state: string, over: Record<string, unknown> = {}) => ({ name, profile: "repo", state, label: state, elapsedSec: 1, questions: [], reviews: [], ...over });

describe("MA-17: matching", () => {
  it("case- and diacritics-insensitive substrings", () => {
    assert.equal(fold("Ýlem Čapek ÉCOLE"), "ylem capek ecole");
    assert.equal(fold("Straße"), "straße");
    assert.ok(fold("Přidat ODDS-api").includes(fold("odds-API")));
    assert.ok(fold("Café crème").includes(fold("creme")));
  });

  it("highlight segments, every occurrence, on the original text (accents kept)", () => {
    assert.deepEqual(highlight("Café crème café", "CAFE"), [{ text: "Café", hit: true }, { text: " crème ", hit: false }, { text: "café", hit: true }]);
    assert.deepEqual(highlight("odds-api", "api"), [{ text: "odds-", hit: false }, { text: "api", hit: true }]);
    assert.deepEqual(highlight("nothing", "zz"), [{ text: "nothing", hit: false }]);
    assert.deepEqual(highlight("e\u0301t\u00e9", "ete"), [{ text: "e\u0301t\u00e9", hit: true }], "decomposed and composed accents alike");
    assert.deepEqual(highlight("abc", ""), [{ text: "abc", hit: false }]);
    assert.deepEqual(highlight("📲 Mini App · close odds-cache", "odds"), [{ text: "📲 Mini App · close ", hit: false }, { text: "odds", hit: true }, { text: "-cache", hit: false }], "after an emoji (two UTF-16 units)");
  });
});

describe("MA-17: the search index", () => {
  const snap = (id: string, over: Partial<Snapshot> = {}) => fixtureSnapshot(id, {
    children: [child("odds-api", "working", { label: "working · wo-3" }), child("web", "asking", { questions: [{ id: "q-2", text: "Ship v1 or v2 of the odds API?", toUser: true }] })] as never,
    needsYou: [{ kind: "question", child: "web", text: "Ship v1 or v2 of the odds API?", action: { ref: "web/q-2", kind: "answer", allowText: true } }] as never,
    feed: [{ at: T0 - 5_000, child: "odds-api", kind: "report", text: "odds-api ✓ reported done on order 3" }, { at: T0 - 1_000, kind: "note", text: "Café closed" }],
    remote: [{ at: T0 - 2_000, surface: "miniapp", action: "close", target: "odds-api", userId: 42, result: "done" }] as never,
    ...over,
  });

  it("groups Sessions / Children / Needs you / Feed / Remote actions, each with where a tap goes", () => {
    const index = new SearchIndex();
    index.update([{ summary: summary("s1", "ABC-1 · odds"), snapshot: snap("s1") }, { summary: summary("s2", "DOCS-2 · handbook") }]);
    const groups = index.query("odds");
    assert.deepEqual(groups.map((group) => group.kind), ["sessions", "children", "needs", "feed", "remote"]);
    const by = Object.fromEntries(groups.map((group) => [group.kind, group]));
    assert.deepEqual(by.sessions.results[0].target, { route: { view: "session", id: "s1", seg: "children", auto: true } });
    assert.deepEqual(by.children.results[0].target, { route: { view: "child", id: "s1", child: "odds-api" } });
    assert.deepEqual(by.needs.results[0].target, { route: { view: "tabs", tab: "needs" }, focus: { kind: "card", sessionId: "s1", ref: "web/q-2" } });
    assert.deepEqual(by.feed.results[0].target, { route: { view: "report", id: "s1", child: "odds-api", at: T0 - 5_000 } }, "a report line opens its report");
    assert.deepEqual(by.remote.results[0].target, { route: { view: "remote" } });
    assert.equal(by.children.results[0].session, "ABC-1 · odds");
    assert.equal(index.query("café")[0].kind, "feed");
    assert.deepEqual(index.query("cafe")[0].results[0].target, { route: { view: "session", id: "s1", seg: "feed" } }, "a plain line opens its session's Feed");
    assert.deepEqual(index.query("handbook").map((group) => group.kind), ["sessions"], "a session without its snapshot: by its title");
    assert.deepEqual(index.query("   "), []);
  });

  it("cached data is marked (read-only); a result counts and caps per group", () => {
    const index = new SearchIndex();
    const many = fixtureSnapshot("s1", { feed: Array.from({ length: 30 }, (_, i) => ({ at: T0 - i, kind: "note", text: `odds note ${i}` })) });
    index.update([{ summary: summary("s1"), snapshot: many, cached: true }]);
    const feed = index.query("odds note").find((group) => group.kind === "feed")!;
    assert.equal(feed.total, 30);
    assert.equal(feed.results.length, 8);
    assert.equal(feed.results[0].title, "odds note 0", "newest first");
    assert.ok(feed.results.every((result) => result.cached));
  });

  it("incremental: an unchanged snapshot isn't indexed again; a removed session goes", () => {
    const index = new SearchIndex();
    const s1 = snap("s1");
    index.update([{ summary: summary("s1"), snapshot: s1 }]);
    const built = index.builds;
    index.update([{ summary: summary("s1"), snapshot: s1 }]);
    assert.equal(index.builds, built, "same snapshot: nothing rebuilt");
    index.update([{ summary: summary("s1"), snapshot: { ...s1, updatedAt: T0 + 1 } }]);
    assert.equal(index.builds, built + 1);
    index.update([]);
    assert.deepEqual(index.query("odds"), []);
  });

  it("within a frame: 20 sessions × 200 Feed items, one session updated and a query < 16 ms", () => {
    const rows = Array.from({ length: 20 }, (_, s) => ({
      summary: summary(`s${s}`, `Session ${s} · repo`),
      snapshot: fixtureSnapshot(`s${s}`, {
        children: Array.from({ length: 6 }, (_, c) => child(`child-${s}-${c}`, "working")) as never,
        feed: Array.from({ length: 200 }, (_, i) => ({ at: T0 - i * 1000, child: `child-${s}-${i % 6}`, kind: i % 3 ? "note" : "report", text: `child-${s}-${i % 6} did step ${i} of the odds refactor, réviewed` })),
      }),
    }));
    const index = new SearchIndex();
    const first = performance.now();
    index.update(rows);
    const build = performance.now() - first;
    const times: number[] = [];
    for (let i = 0; i < 20; i++) {
      rows[i % 20] = { ...rows[i % 20], snapshot: { ...rows[i % 20].snapshot, updatedAt: T0 + i + 1 } };
      const start = performance.now();
      index.update(rows);
      const groups = index.query(i % 2 ? "reviewed" : "odds");
      times.push(performance.now() - start);
      assert.ok(groups.length);
    }
    times.sort((a, b) => a - b);
    assert.ok(times[10] < 16, `update + query median ${times[10].toFixed(2)} ms (first build ${build.toFixed(1)} ms)`);
    if (process.env.SHOW_TIMES) console.log(`first build ${build.toFixed(1)} ms; update + query median ${times[10].toFixed(2)} ms, max ${times.at(-1)!.toFixed(2)} ms`);
  });
});

describe("MA-17: filters", () => {
  const now = new Date(2026, 11, 16, 15, 0).getTime();
  const feed = [
    { at: now - 10 * 60_000, child: "api", kind: "report", text: "api reported" },
    { at: now - 30 * 60_000, child: "web", kind: "review", text: "web reviewed" },
    { at: now - 2 * 3_600_000, child: "api", kind: "question", text: "api asks" },
    { at: now - 26 * 3_600_000, kind: "remote", text: "📲 close db" },
    { at: now - 3 * 86_400_000, kind: "note", text: "a note" },
    { at: now - 9 * 86_400_000, child: "api", kind: "gate", text: "old gate" },
  ];

  it("time windows: the last hour, since local midnight, the last 7 days", () => {
    assert.equal(timeStart("1h", now), now - 3_600_000);
    assert.equal(timeStart("today", now), new Date(2026, 11, 16).getTime());
    assert.equal(timeStart("week", now), now - 7 * 86_400_000);
  });

  it("Feed: by child, by kind (reports, reviews, questions, remote, notes), by time, and combined", () => {
    assert.deepEqual(filterFeed(feed, { child: "api" }, now).map((item) => item.text), ["api reported", "api asks", "old gate"]);
    assert.deepEqual(filterFeed(feed, { kinds: ["reviews"] }, now).map((item) => item.text), ["web reviewed", "old gate"]);
    assert.deepEqual(filterFeed(feed, { kinds: ["remote", "notes"] }, now).map((item) => item.text), ["📲 close db", "a note"]);
    assert.deepEqual(filterFeed(feed, { time: "1h" }, now).map((item) => item.text), ["api reported", "web reviewed"]);
    assert.deepEqual(filterFeed(feed, { time: "today" }, now).length, 3);
    assert.deepEqual(filterFeed(feed, { child: "api", kinds: ["reports", "questions"], time: "today" }, now).map((item) => item.text), ["api reported", "api asks"]);
    assert.equal(filterFeed(feed, {}, now).length, feed.length);
    assert.equal(activeCount({ child: "api", kinds: ["reports", "questions"], time: "today" }), 4, "one per chip");
    assert.equal(activeCount({}), 0);
  });

  it("Children: by state (working, needs you, ready, failed, closed) and unread; closed ones from the Feed", () => {
    const children = [child("a", "working"), child("b", "asking"), child("c", "approval"), child("d", "ready"), child("e", "failed"), child("f", "stalled"), child("g", "reported", { unread: true }), child("h", "waiting", { questions: [{ id: "q-1", text: "?", toUser: true }] })] as never[];
    const names = (f: Parameters<typeof filterChildren>[1]) => filterChildren(children as never, f).map((item: { name: string }) => item.name);
    assert.deepEqual(names({ states: ["working"] }), ["a"]);
    assert.deepEqual(names({ states: ["needs"] }), ["b", "c", "h"]);
    assert.deepEqual(names({ states: ["ready"] }), ["d"]);
    assert.deepEqual(names({ states: ["failed"] }), ["e", "f"]);
    assert.deepEqual(names({ unread: true }), ["g"]);
    assert.deepEqual(names({ states: ["working", "failed"], unread: true }), [], "states and unread both apply");
    assert.deepEqual(names({}), ["a", "b", "c", "d", "e", "f", "g", "h"]);
    const snapshot = fixtureSnapshot("s1", { children: [child("a", "working")] as never, feed: [{ at: 1, child: "old", kind: "close", text: "old closed" }, { at: 2, child: "a", kind: "close", text: "a closed (reopened since)" }, { at: 3, child: "older", kind: "close", text: "older closed" }] });
    assert.deepEqual(closedChildren(snapshot), [{ name: "older", at: 3 }, { name: "old", at: 1 }]);
    assert.equal(activeCount({ states: ["working", "failed"], unread: true }), 3);
  });

  it("Remote actions: a time window besides surface and result", () => {
    const remote = [{ at: now - 10 * 60_000, surface: "miniapp", action: "close", target: "db", userId: 42, result: "done" }, { at: now - 5 * 3_600_000, surface: "telegram", action: "steer", userId: 42, result: "done" }];
    const sessions = [{ summary: summary("s1"), snapshot: fixtureSnapshot("s1", { remote } as never) }];
    assert.equal(remoteGroups(sessions, { surface: "all", result: "all", time: "1h" }, now)[0].entries.length, 1);
    assert.equal(remoteGroups(sessions, { surface: "all", result: "all" }, now)[0].entries.length, 2);
  });
});

describe("MA-17: saved filters", () => {
  type Cloud = { getItem(key: string, cb: (error: unknown, value?: string) => void): void; setItem(key: string, value: string, cb?: (error: unknown) => void): void };
  const device = () => {
    const items = new Map<string, string>();
    return { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value), removeItem: (key: string) => void items.delete(key), items };
  };

  it("a fresh device saves nothing before Telegram's storage answers; then ≤ 10, named, by scope", () => {
    let answer: ((error: unknown, value?: string) => void) | undefined;
    const writes: string[] = [];
    const cloud: Cloud = { getItem: (_key, cb) => void (answer = cb), setItem: (_key, value, cb) => (writes.push(value), cb?.(null)) };
    const store = new FilterStore({ cloud, local: device(), now: () => T0, changed: () => {} });
    const feedFilter: SavedFilter = { id: "f1", name: "API reports", scope: "feed", filter: { child: "api", kinds: ["reports"] } };
    assert.equal(store.ready(), false);
    assert.equal(store.save(feedFilter), false, "no cloud write before the first read");
    assert.deepEqual(writes, []);
    answer!(null, "");
    assert.equal(store.ready(), true);
    assert.equal(store.save(feedFilter), true);
    assert.equal(writes.length, 1);
    assert.deepEqual(store.list("feed").map((item) => item.name), ["API reports"]);
    assert.deepEqual(store.list("children"), []);
    for (let i = 0; i < 12; i++) store.save({ id: `c${i}`, name: `kids ${i}`, scope: "children", filter: { states: ["working"] } });
    assert.equal(store.list().length, FILTERS_MAX);
    assert.equal(FILTERS_MAX, 10);
    assert.equal(store.save({ id: "x", name: "", scope: "feed", filter: {} }), false, "a name is needed");
    store.remove("f1");
    assert.ok(!store.list().some((item) => item.id === "f1"));
  });

  it("Telegram's read fails: this device only, on request; a device with its own copy keeps working", () => {
    let answer: ((error: unknown, value?: string) => void) | undefined;
    const cloud: Cloud = { getItem: (_key, cb) => void (answer = cb), setItem: () => {} };
    const store = new FilterStore({ cloud, local: device(), now: () => T0, changed: () => {} });
    store.ready();
    answer!("boom");
    assert.equal(store.stuck(), true);
    store.useDeviceOnly();
    assert.equal(store.save({ id: "f1", name: "mine", scope: "feed", filter: { time: "today" } }), true);
    assert.equal(store.list().length, 1);
  });
});
