// rv-61 (MA-15 review): cached data never sends (one choke point: the action client, fetches included); a session
// shown from a late cache read is loaded live when opened; a failed refresh keeps what shows and its own banner; a
// deep link waits for live data; Clear cache reports success only once every entry is gone (a failed delete stays
// indexed and is retried), and another user's entries are gone before anything is shown.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { ActionClient, type ActionBody } from "../miniapp/web/actions.ts";
import { memoryKV, SnapshotCache, type KV } from "../miniapp/web/cache.ts";
import { afterFailure, focusReady, hydrate, needsLive, unreachable, type Loaded } from "../miniapp/web/open-flow.ts";
import { CACHED_BLOCK } from "../miniapp/web/model.ts";
import type { SessionSummary, Snapshot } from "../miniapp/shared/snapshot.ts";
import { snapshot as fixtureSnapshot, T0 } from "./miniapp-fixtures.ts";

const summary = (id: string) => ({ sessionId: id, title: id, updatedAt: T0, online: true, needsYou: 0, counts: { children: 0, working: 0, asking: 0, reported: 0, done: 0, failed: 0 } }) as SessionSummary;

describe("rv-61 1: cached data sends nothing (the action client refuses at dispatch)", () => {
  const BODIES: ActionBody[] = [
    { kind: "steer", text: "hi" }, { kind: "order", child: "api", text: "go" }, { kind: "stop" }, { kind: "close", child: "api" },
    { kind: "answer", ref: "api/q-1", choice: 0 }, { kind: "approve", ref: "launch-1", yes: true }, { kind: "gate", ref: "review-1", decision: "skip" },
    { kind: "setting", name: "review", value: "off" }, { kind: "goal", op: "pause", rev: "0123456789ab" }, { kind: "notify", type: "events", mode: "off" },
    { kind: "seen", child: "api" }, { kind: "budget", daily: 5 }, { kind: "launch-request", profile: "repo", cwdKey: "0123456789ab", worktree: true, task: "t" },
    { kind: "fetch", what: "conversation" }, { kind: "fetch", what: "diff", child: "api", commit: "abcdef1" }, { kind: "fetch", what: "report", child: "api", eventAt: T0 },
    { kind: "fetch", what: "timeline", child: "api" }, { kind: "fetch", what: "pane", child: "api" },
  ] as ActionBody[];

  it("every kind, fetches included: no POST, the reason given; a live session sends", async () => {
    const posts: string[] = [];
    const blocked: Array<[string, string]> = [];
    let cached = true;
    const client = new ActionClient({
      headers: () => ({}), uuid: () => `id-${posts.length}-${Math.random().toString(36).slice(2, 8)}`, onChange: () => {},
      fetch: (async (url: string, init?: RequestInit) => (posts.push(`${init?.method} ${url}`), new Response(JSON.stringify({ id: "x", status: "queued" }), { status: 202 }))) as typeof fetch,
      blocked: (sessionId) => (cached && sessionId === "s1" ? CACHED_BLOCK : undefined),
      onBlocked: (key, why) => void blocked.push([key, why]),
    });
    for (const [i, body] of BODIES.entries()) await client.send(`k${i}`, "s1", body, "said");
    assert.deepEqual(posts, []);
    assert.equal(blocked.length, BODIES.length);
    assert.ok(blocked.every(([, why]) => why === CACHED_BLOCK));
    assert.equal(client.tracked.size, 0, "nothing tracked: a view asks again once live");
    // A failed one (from before) asked again while cached: Retry and askAgain send nothing either.
    cached = false;
    const failing = new ActionClient({
      headers: () => ({}), uuid: () => "id-f", onChange: () => {}, fetch: (async () => { throw new TypeError("down"); }) as typeof fetch,
      blocked: () => (cached ? CACHED_BLOCK : undefined), onBlocked: (key, why) => void blocked.push([key, why]),
    });
    await failing.send("kf", "s1", { kind: "steer", text: "x" }, "x");
    assert.equal(failing.tracked.get("kf")?.status, "failed");
    cached = true;
    let fetched = 0;
    (failing as any).o.fetch = (async () => (fetched++, new Response("{}", { status: 202 }))) as typeof fetch;
    await failing.retry("kf");
    assert.equal(await failing.askAgain("kf"), "busy", "cached: nothing goes, nothing is let go");
    assert.equal(fetched, 0);
    cached = false;
    await client.send("live", "s1", { kind: "steer", text: "now" }, "now");
    assert.equal(posts.length, 1, "live: it goes");
  });

  it("the app wires it: the client's gate is the session's cache; views don't even ask while cached", () => {
    const app = readFileSync(new URL("../miniapp/web/app.ts", import.meta.url), "utf8");
    assert.match(app, /blocked: \(sessionId\) => \(isCached\(sessionId\) \? CACHED_BLOCK : undefined\)/);
    assert.match(app, /function artifactFor[\s\S]{0,700}!isCached\(sessionId\)/, "artifact fetches (report, diff, timeline, Peek) wait for live data");
    assert.match(app, /function leadPanel[\s\S]{0,900}!isCached\(sessionId\)/, "the conversation's first fetch too");
  });
});

describe("rv-61 2: a late cache read never leaves a session read-only", () => {
  it("cached data, whenever it came, is loaded live when opened (and by the shown sessions' pass)", () => {
    const cached: Loaded<Snapshot> = { data: fixtureSnapshot("s1"), cachedAt: T0 };
    assert.equal(needsLive(cached, false, true), true, "opened: a live GET");
    assert.equal(needsLive(cached, false, false), true, "shown");
    assert.equal(needsLive(cached, true, true), false, "one on its way already");
    assert.equal(needsLive({ data: fixtureSnapshot("s1") }, false, true), false, "live");
    assert.equal(needsLive(undefined, false, false), true);
    assert.equal(needsLive({ error: "network" }, false, false), false, "a failure isn't asked again on every render");
    assert.equal(needsLive({ error: "network" }, false, true), true, "opening asks again");
    assert.equal(needsLive({ ...cached, error: "network" }, false, false), false);
    assert.equal(needsLive({ ...cached, error: "network" }, false, true), true);
  });

  it("hydration fills only what nothing live has, and says which (loaded live at once when the list is live)", () => {
    const state = { list: { data: [summary("s1"), summary("s2")] } as Loaded<SessionSummary[]>, sessions: new Map<string, Loaded<Snapshot>>([["s2", { data: fixtureSnapshot("s2") }]]) };
    const filled = hydrate(state, { list: { data: [summary("old")], at: T0 }, sessions: new Map([["s1", { data: fixtureSnapshot("s1"), at: T0 }], ["s2", { data: fixtureSnapshot("stale"), at: T0 }]]) });
    assert.deepEqual(filled, { list: false, sessions: ["s1"] });
    assert.equal(state.list.data!.length, 2, "the live list stays");
    assert.equal(state.sessions.get("s2")!.data!.sessionId, "s2", "the live snapshot stays");
    assert.equal(state.sessions.get("s1")!.cachedAt, T0);
    assert.equal(state.sessions.get("s1")!.loading, undefined, "not marked as on its way");
  });
});

describe("rv-61 3: a failed refresh keeps what shows, and its own banner", () => {
  it("the snapshot there at the failure stays (one hydrated meanwhile too), marked; the banner is the list's or the session's own", () => {
    const hydrated: Loaded<Snapshot> = { data: fixtureSnapshot("s1"), cachedAt: T0 };
    const after = afterFailure(hydrated);
    assert.equal(after.data!.sessionId, "s1");
    assert.equal(after.cachedAt, T0);
    assert.equal(after.error, "network");
    assert.deepEqual(afterFailure(undefined), { loading: false, error: "network" });
    const list: Loaded<SessionSummary[]> = { data: [summary("s1"), summary("s2")] };
    assert.equal(unreachable(list, after), true, "its own failure, whatever a sibling did");
    assert.equal(unreachable(list, { data: fixtureSnapshot("s2") }), false);
    assert.equal(unreachable({ ...list, error: "network" }, { data: fixtureSnapshot("s2") }), true, "the list's failure");
  });

  it("the app bases the banner on them (and keeps the current entry on a failure)", () => {
    const app = readFileSync(new URL("../miniapp/web/app.ts", import.meta.url), "utf8");
    assert.match(app, /unreachable\(state\.list, id \? state\.sessions\.get\(id\) : undefined\)/);
    assert.match(app, /state\.sessions\.set\(id, afterFailure\(state\.sessions\.get\(id\)\)\)/);
  });
});

describe("rv-61 4: a deep link waits for live data", () => {
  it("the focus lands only on the live list and the session's live snapshot", () => {
    const live: Loaded<SessionSummary[]> = { data: [summary("s1")] };
    assert.equal(focusReady({ ...live, cachedAt: T0 }, { data: fixtureSnapshot("s1") }), false, "cached list");
    assert.equal(focusReady(live, { data: fixtureSnapshot("s1"), cachedAt: T0 }), false, "cached snapshot: 'no longer waiting' could be wrong");
    assert.equal(focusReady(live, undefined), false);
    assert.equal(focusReady(live, { data: fixtureSnapshot("s1") }), true);
    const app = readFileSync(new URL("../miniapp/web/app.ts", import.meta.url), "utf8");
    assert.match(app, /function landFocus\(\): void \{\s*if \(!cardFocus\) return;\s*\/\/[^\n]*\n\s*if \(!focusReady\(/);
  });
});

describe("rv-61 5: Clear cache: success only when everything is gone", () => {
  /** A KV whose removal of keys matching `failing` fails `times` times. */
  function flaky(times: number, failing: RegExp): KV & { dump(): Map<string, string> } {
    const kv = memoryKV();
    let left = times;
    return { ...kv, dump: kv.dump, remove: async (key) => {
      if (failing.test(key) && left > 0) {
        left--;
        throw new Error("transient");
      }
      return kv.remove(key);
    } };
  }

  it("a transient failure: the entry stays indexed, not success; the next Clear removes it", async () => {
    const kv = flaky(3, /:s:/);
    const cache = new SnapshotCache(kv, 42, () => T0);
    await cache.saveList([summary("s1")]);
    await cache.saveSession("s1", fixtureSnapshot("s1"));
    assert.equal(await cache.clear(), false, "not all gone: no success");
    const index = JSON.parse(kv.dump().get("flock-cache-index")!);
    assert.deepEqual(index.sessions.map((slot: { id: string }) => slot.id), ["s1"], "kept indexed for a retry");
    assert.equal(index.list, undefined, "what went is out of the index");
    assert.ok([...kv.dump().keys()].some((key) => key.includes(":s:")));
    assert.equal(await cache.clear(), true);
    assert.equal(kv.dump().size, 0);
  });

  it("a retry within one Clear covers a single hiccup", async () => {
    const kv = flaky(1, /:s:/);
    const cache = new SnapshotCache(kv, 42, () => T0);
    await cache.saveSession("s1", fixtureSnapshot("s1"));
    assert.equal(await cache.clear(), true);
    assert.equal(kv.dump().size, 0);
  });

  it("another user's entries: wiped (with retries) before anything is shown or written; failing, nothing is used", async () => {
    const kv = flaky(10, /:s:/);
    const theirs = new SnapshotCache(kv, 7, () => T0);
    await theirs.saveSession("s9", fixtureSnapshot("s9"));
    const mine = new SnapshotCache(kv, 42, () => T0);
    assert.equal((await mine.load()).sessions.size, 0);
    await mine.saveList([summary("s1")]);
    assert.ok(![...kv.dump().keys()].some((key) => key.startsWith("flock-cache:42:")), "nothing written while theirs remain");
    assert.equal(JSON.parse(kv.dump().get("flock-cache-index")!).user, 7, "still indexed to be wiped");
    // The device recovers: the next look wipes theirs, then mine work.
    const recovered = new SnapshotCache(memoryKVFrom(kv.dump()), 42, () => T0);
    assert.equal((await recovered.load()).sessions.size, 0);
    await recovered.saveList([summary("s1")]);
    assert.deepEqual((await recovered.load()).list!.data.map((row) => row.sessionId), ["s1"]);
  });

  it("the app shows success only when Clear says all is gone", () => {
    const app = readFileSync(new URL("../miniapp/web/app.ts", import.meta.url), "utf8");
    assert.match(app, /if \(!\(await deviceCache\.clear\(\)\)\)/);
  });
});

function memoryKVFrom(items: Map<string, string>) {
  const kv = memoryKV();
  for (const [key, value] of items) void kv.set(key, value);
  return kv;
}
