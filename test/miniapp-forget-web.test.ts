// MA-19: removing inactive sessions in the app, without a DOM (miniapp/web/forget.ts, cache.ts forget). Which rows get
// Remove and when Settings shows Clear offline; the device cache entry goes only after the relay removed the session
// (204) or for a row only the cache shows; a 409 (back online), a failure or a timeout keeps the row and its entry;
// Clear offline removes exactly the ids the relay names.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { memoryKV, SnapshotCache } from "../miniapp/web/cache.ts";
import { dropFrom, forgetSessions, offlineIds, removeKind } from "../miniapp/web/forget.ts";
import type { Loaded } from "../miniapp/web/open-flow.ts";
import type { SessionSummary, Snapshot } from "../miniapp/shared/snapshot.ts";
import { snapshot, T0 } from "./miniapp-fixtures.ts";
import { webModule } from "./miniapp-web-source.ts";

const row = (id: string, online: boolean) => ({ sessionId: id, title: id, updatedAt: T0, online, needsYou: 0, counts: { children: 0, working: 0, asking: 0, reported: 0, done: 0, failed: 0 } }) as SessionSummary;
const live = (...rows: SessionSummary[]): Loaded<SessionSummary[]> => ({ data: rows });

/** A device cache holding the list and these sessions' snapshots, and the app state shown from it. */
async function device(rows: SessionSummary[]) {
  const kv = memoryKV();
  const cache = new SnapshotCache(kv, 42, () => T0);
  await cache.saveList(rows);
  for (const one of rows) await cache.saveSession(one.sessionId, snapshot(one.sessionId));
  const state = { list: live(...rows), sessions: new Map<string, Loaded<Snapshot>>(rows.map((one) => [one.sessionId, { data: snapshot(one.sessionId) }])) };
  const cached = async () => {
    const loaded = await cache.load();
    return { list: (loaded.list?.data ?? []).map((one) => one.sessionId), sessions: [...loaded.sessions.keys()].sort() };
  };
  return { kv, cache, state, cached, drop: async (ids: readonly string[]) => (dropFrom(state, ids), void (await cache.forget(ids))) };
}
const respond = (status: number, body?: unknown) => (async () => new Response(body === undefined ? null : JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("MA-19: which rows get Remove, and when Clear offline shows", () => {
  it("an offline row of a live list: the relay's Remove; an online one: none; one not listed: none", () => {
    const list = live(row("on", true), row("off", false));
    assert.equal(removeKind(list, "off"), "relay");
    assert.equal(removeKind(list, "on"), undefined);
    assert.equal(removeKind(list, "nope"), undefined);
  });

  it("a list only the cache shows: each row's Remove is this device's (online or not), once the relay didn't answer; none while it loads", () => {
    const cached: Loaded<SessionSummary[]> = { data: [row("on", true), row("off", false)], cachedAt: T0, loading: false, error: "network" };
    assert.equal(removeKind(cached, "on"), "local");
    assert.equal(removeKind(cached, "off"), "local");
    assert.equal(removeKind({ ...cached, loading: true }, "off"), undefined, "the live list may come any moment");
    // A live list again after a failed refresh: the relay's rules.
    assert.equal(removeKind({ data: [row("off", false)], error: "network" }, "off"), "relay");
  });

  it("Clear offline (n): the live list's offline sessions; none from a cached list or no list", () => {
    assert.deepEqual(offlineIds(live(row("a", false), row("b", true), row("c", false))), ["a", "c"]);
    assert.deepEqual(offlineIds(live(row("b", true))), [], "0: hidden");
    assert.deepEqual(offlineIds({ data: [row("a", false)], cachedAt: T0 }), []);
    assert.deepEqual(offlineIds({ loading: true }), []);
  });
});

describe("MA-19: removing, and what goes from the app and the device cache", () => {
  it("204: the row, its session and its cache entry (snapshot and list row) go; the others stay", async () => {
    const { state, cached, drop } = await device([row("a", false), row("b", true)]);
    const calls: Array<[string, string | undefined]> = [];
    const fetcher = (async (url: string, init?: RequestInit) => (calls.push([String(url), init?.method]), new Response(null, { status: 204 }))) as unknown as typeof fetch;
    assert.deepEqual(await forgetSessions({ kind: "relay", id: "a" }, { fetch: fetcher, headers: () => ({ "x-telegram-init-data": "d" }), drop }), { kind: "removed", ids: ["a"] });
    assert.deepEqual(calls, [["/api/v1/app/sessions/a", "DELETE"]]);
    assert.deepEqual(state.list.data!.map((one) => one.sessionId), ["b"]);
    assert.deepEqual([...state.sessions.keys()], ["b"]);
    assert.deepEqual(await cached(), { list: ["b"], sessions: ["b"] });
  });

  it("409 (came back online), 401, 429, a 5xx, a network failure or a timeout: the row and its cache entry stay", async () => {
    for (const [why, fetcher] of [
      ["409", respond(409, { error: "the session is online" })], ["401", respond(401)], ["429", respond(429)], ["503", respond(503)],
      ["network", (async () => { throw new TypeError("Failed to fetch"); }) as unknown as typeof fetch],
      ["timeout", ((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))) as unknown as typeof fetch],
    ] as const) {
      const { state, cached, drop } = await device([row("a", false)]);
      const outcome = await forgetSessions({ kind: "relay", id: "a" }, { fetch: fetcher, headers: () => ({}), drop, timeoutMs: 20 });
      assert.deepEqual(outcome, why === "409" ? { kind: "online" } : { kind: "failed" }, why);
      assert.deepEqual(state.list.data!.map((one) => one.sessionId), ["a"], why);
      assert.ok(state.sessions.has("a"), why);
      assert.deepEqual(await cached(), { list: ["a"], sessions: ["a"] }, why);
    }
  });

  it("404 (the relay doesn't have it: only this device did): this device's copy goes", async () => {
    const { cached, drop } = await device([row("a", false)]);
    assert.deepEqual(await forgetSessions({ kind: "relay", id: "a" }, { fetch: respond(404, { error: "not found" }), headers: () => ({}), drop }), { kind: "removed", ids: ["a"] });
    assert.deepEqual(await cached(), { list: [], sessions: [] });
  });

  it("a cache-only row: this device's copy goes, nothing is asked of the relay", async () => {
    const { cached, drop } = await device([row("a", true), row("b", false)]);
    const fetcher = (async () => assert.fail("no request for a cache-only row")) as unknown as typeof fetch;
    assert.deepEqual(await forgetSessions({ kind: "local", id: "a" }, { fetch: fetcher, headers: () => ({}), drop }), { kind: "removed", ids: ["a"] });
    assert.deepEqual(await cached(), { list: ["b"], sessions: ["b"] });
  });

  it("Clear offline: exactly the ids the relay removed go (one back online in between stays); a bad answer removes nothing", async () => {
    const { state, cached, drop } = await device([row("a", false), row("b", false), row("c", true)]);
    const calls: string[] = [];
    const fetcher = (async (url: string, init?: RequestInit) => (calls.push(`${init?.method} ${url}`), new Response(JSON.stringify({ removed: ["a"] }), { status: 200 }))) as unknown as typeof fetch;
    assert.deepEqual(await forgetSessions({ kind: "relay" }, { fetch: fetcher, headers: () => ({}), drop }), { kind: "removed", ids: ["a"] });
    assert.deepEqual(calls, ["POST /api/v1/app/sessions/clear-offline"]);
    assert.deepEqual(state.list.data!.map((one) => one.sessionId), ["b", "c"]);
    assert.deepEqual(await cached(), { list: ["b", "c"], sessions: ["b", "c"] });
    for (const body of [{ removed: "b" }, { removed: [1] }, {}, null]) {
      assert.deepEqual(await forgetSessions({ kind: "relay" }, { fetch: respond(200, body), headers: () => ({}), drop }), { kind: "failed" }, JSON.stringify(body));
    }
    assert.deepEqual(await cached(), { list: ["b", "c"], sessions: ["b", "c"] });
  });

  it("the cache's forget: another user's entries are never touched; a failing storage says so (false)", async () => {
    const kv = memoryKV();
    await new SnapshotCache(kv, 42, () => T0).saveSession("a", snapshot("a"));
    const before = new Map(kv.dump());
    assert.equal(await new SnapshotCache(kv, undefined, () => T0).forget(["a"]), true, "no user: nothing to do");
    assert.deepEqual(kv.dump(), before);
    const broken = { ...kv, remove: async () => { throw new Error("storage down"); } };
    assert.equal(await new SnapshotCache(broken, 42, () => T0).forget(["a"]), false);
  });
});

describe("MA-19: the app's wiring (source)", () => {
  it("rows, the offline banner and Settings use the rules above; one shared removal; a plain confirm, not the guard", () => {
    const sessions = webModule("screens/sessions.ts");
    assert.match(sessions, /removeKind\(state\.list, card\.id\)/);
    assert.match(sessions, /remove && removeButton\(card\.id, `Remove \$\{card\.title\}/);
    const parts = webModule("ui/parts.ts");
    assert.match(parts, /"data-act": "remove-session", "data-id": id, disabled: removing\.has\(id\), "aria-label": label/);
    // The session screen's offline banners: Pi offline (health) and the plain one, offline in the live list only.
    assert.match(parts, /now\.reason === "pi" && id && removeKind\(state\.list, id\) === "relay" && removeButton\(/);
    assert.match(parts, /removeKind\(state\.list, id\) === "relay" && removeButton\(id, `Remove \$\{summary\.title\}`\)/);
    assert.match(webModule("screens/settings.ts"), /offlineIds\(state\.list\)/);
    assert.match(webModule("screens/settings.ts"), /`Clear offline \(\$\{offline\.length\}\)`/);
    const data = webModule("data.ts");
    assert.match(data, /forgetSessions\(/);
    assert.doesNotMatch(data + sessions + webModule("screens/settings.ts"), /guard\(.*remove|guard\(.*clear-offline/);
    assert.match(sessions + webModule("screens/settings.ts"), /confirmAsk\(/);
    assert.match(webModule("app.ts"), /\.\.\.sessionsHandlers,/);
  });
});
