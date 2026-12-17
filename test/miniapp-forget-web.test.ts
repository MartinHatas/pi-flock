// MA-19: removing inactive sessions in the app, without a DOM (miniapp/web/forget.ts, cache.ts forget). Which rows get
// Remove and when Settings shows Clear offline; the device cache entry goes only after the relay removed the session
// (204) or for a row only the cache shows; a 409 (back online), a failure or a timeout keeps the row and its entry;
// Clear offline removes exactly the ids the relay names. rv-67: a confirm whose kind changed is asked again; a
// cache-only row goes only once storage removed it; no route is left on a removed session; one removal at a time.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { memoryKV, SnapshotCache } from "../miniapp/web/cache.ts";
import { clearToast, dropFrom, offlineIds, removeKind, Remover, removeToast, type RemoveOutcome } from "../miniapp/web/forget.ts";
import type { Route } from "../miniapp/web/model.ts";
import type { Loaded } from "../miniapp/web/open-flow.ts";
import type { SessionSummary, Snapshot } from "../miniapp/shared/snapshot.ts";
import { snapshot, T0 } from "./miniapp-fixtures.ts";
import { webModule } from "./miniapp-web-source.ts";

const row = (id: string, online: boolean) => ({ sessionId: id, title: `T ${id}`, updatedAt: T0, online, needsYou: 0, counts: { children: 0, working: 0, asking: 0, reported: 0, done: 0, failed: 0 } }) as SessionSummary;
const live = (...rows: SessionSummary[]): Loaded<SessionSummary[]> => ({ data: rows });
const respond = (status: number, body?: unknown) => (async () => new Response(body === undefined ? null : JSON.stringify(body), { status })) as unknown as typeof fetch;

/**
 * A device: its cache holding the list and these sessions' snapshots, the app state shown from it (a stack too), and a
 * Remover wired as the app wires it. `confirm` answers the confirms (and may change the state meanwhile).
 */
async function device(rows: SessionSummary[], options: { fetch?: typeof fetch; confirm?: (text: string) => Promise<boolean>; storageFails?: boolean; stack?: Route[] } = {}) {
  const kv = memoryKV();
  const cache = new SnapshotCache(kv, 42, () => T0);
  await cache.saveList(rows);
  for (const one of rows) await cache.saveSession(one.sessionId, snapshot(one.sessionId));
  const state = {
    list: live(...rows),
    sessions: new Map<string, Loaded<Snapshot>>(rows.map((one) => [one.sessionId, { data: snapshot(one.sessionId) }])),
    stack: options.stack ?? ([{ view: "tabs", tab: "sessions" }] as Route[]),
  };
  const confirms: string[] = [];
  const calls: string[] = [];
  const fetcher = options.fetch ?? respond(204);
  const remover = new Remover({
    fetch: (async (url: string, init?: RequestInit) => (calls.push(`${init?.method} ${url}`), fetcher(url, init))) as unknown as typeof fetch,
    headers: () => ({ "x-telegram-init-data": "d" }),
    list: () => state.list,
    confirm: async (text) => (confirms.push(text), options.confirm ? options.confirm(text) : true),
    forget: async (ids) => (options.storageFails ? false : cache.forget(ids)),
    drop: (ids) => void dropFrom(state, ids),
    timeoutMs: 20,
  });
  const cached = async () => {
    const loaded = await cache.load();
    return { list: (loaded.list?.data ?? []).map((one) => one.sessionId), sessions: [...loaded.sessions.keys()].sort() };
  };
  const shown = () => state.list.data!.map((one) => one.sessionId);
  return { kv, cache, state, cached, shown, remover, confirms, calls };
}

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
    const one = await device([row("a", false), row("b", true)]);
    const outcome = await one.remover.removeOne("a");
    assert.deepEqual(outcome, { kind: "removed", ids: ["a"], where: "relay", cacheFailed: false });
    assert.deepEqual(one.calls, ["DELETE /api/v1/app/sessions/a"]);
    assert.deepEqual(one.confirms, ["Remove T a? It's offline; if its Pi comes back, it shows up again."]);
    assert.deepEqual(one.shown(), ["b"]);
    assert.deepEqual([...one.state.sessions.keys()], ["b"]);
    assert.deepEqual(await one.cached(), { list: ["b"], sessions: ["b"] });
    assert.deepEqual(removeToast(outcome, "T a"), { text: "Removed T a.", tone: "success" });
  });

  it("declined: nothing asked of the relay, nothing removed", async () => {
    const one = await device([row("a", false)], { confirm: async () => false });
    assert.deepEqual(await one.remover.removeOne("a"), { kind: "declined" });
    assert.deepEqual(one.calls, []);
    assert.deepEqual(one.shown(), ["a"]);
  });

  it("409 (came back online), 401, 429, a 5xx, a network failure or a timeout: the row and its cache entry stay", async () => {
    for (const [why, fetcher] of [
      ["409", respond(409, { error: "the session is online" })], ["401", respond(401)], ["429", respond(429)], ["503", respond(503)],
      ["network", (async () => { throw new TypeError("Failed to fetch"); }) as unknown as typeof fetch],
      ["timeout", ((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))) as unknown as typeof fetch],
    ] as const) {
      const one = await device([row("a", false)], { fetch: fetcher });
      const outcome = await one.remover.removeOne("a");
      assert.deepEqual(outcome, why === "409" ? { kind: "online" } : { kind: "failed" }, why);
      assert.deepEqual(one.shown(), ["a"], why);
      assert.ok(one.state.sessions.has("a"), why);
      assert.deepEqual(await one.cached(), { list: ["a"], sessions: ["a"] }, why);
      assert.equal(removeToast(outcome, "T a")!.tone, why === "409" ? "warning" : "error");
      assert.equal(one.remover.current, undefined, "released");
    }
  });

  it("404 (the relay doesn't have it: only this device did): this device's copy goes", async () => {
    const one = await device([row("a", false)], { fetch: respond(404, { error: "not found" }) });
    assert.deepEqual(await one.remover.removeOne("a"), { kind: "removed", ids: ["a"], where: "relay", cacheFailed: false });
    assert.deepEqual(await one.cached(), { list: [], sessions: [] });
  });

  it("a cache-only row: this device's copy goes, nothing is asked of the relay", async () => {
    const one = await device([row("a", true), row("b", false)]);
    one.state.list = { ...one.state.list, cachedAt: T0, error: "network" };
    const outcome = await one.remover.removeOne("a");
    assert.deepEqual(outcome, { kind: "removed", ids: ["a"], where: "local", cacheFailed: false });
    assert.deepEqual(one.calls, []);
    assert.deepEqual(one.confirms, ["Remove T a from this device? The relay isn't answering; if the session is still there, it shows up again."]);
    assert.deepEqual(await one.cached(), { list: ["b"], sessions: ["b"] });
    assert.deepEqual(removeToast(outcome, "T a"), { text: "Removed T a from this device.", tone: "success" });
  });

  it("Clear offline: exactly the ids the relay removed go; a bad answer removes nothing", async () => {
    const one = await device([row("a", false), row("b", false), row("c", true)], { fetch: respond(200, { removed: ["a"] }) });
    const outcome = await one.remover.clearOffline();
    assert.deepEqual(outcome, { kind: "removed", ids: ["a"], where: "relay", cacheFailed: false });
    assert.deepEqual(one.calls, ["POST /api/v1/app/sessions/clear-offline"]);
    assert.deepEqual(one.confirms, ["Remove the 2 offline sessions? Any whose Pi comes back shows up again."]);
    assert.deepEqual(one.shown(), ["b", "c"]);
    assert.deepEqual(await one.cached(), { list: ["b", "c"], sessions: ["b", "c"] });
    for (const body of [{ removed: "b" }, { removed: [1] }, {}, null]) {
      const bad = await device([row("a", false)], { fetch: respond(200, body) });
      assert.deepEqual(await bad.remover.clearOffline(), { kind: "failed" }, JSON.stringify(body));
      assert.deepEqual(await bad.cached(), { list: ["a"], sessions: ["a"] });
    }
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

describe("rv-67: the confirm matches what goes out; storage decides for cache-only rows; routes; one removal at a time", () => {
  it("1: confirmed as this device's, the relay back meanwhile with it offline: asked again as the relay's; no DELETE without that second yes", async () => {
    for (const second of [false, true]) {
      let one!: Awaited<ReturnType<typeof device>>;
      const answers = [true, second];
      one = await device([row("a", false)], {
        confirm: async () => {
          // The relay answers while the first confirm is up: the live list has it offline.
          if (one.confirms.length === 1) one.state.list = live(row("a", false));
          return answers[one.confirms.length - 1];
        },
      });
      one.state.list = { ...one.state.list, cachedAt: T0, error: "network" };
      const outcome = await one.remover.removeOne("a");
      assert.deepEqual(one.confirms, [
        "Remove T a from this device? The relay isn't answering; if the session is still there, it shows up again.",
        "Remove T a? It's offline; if its Pi comes back, it shows up again.",
      ]);
      if (!second) {
        assert.deepEqual(outcome, { kind: "declined" });
        assert.deepEqual(one.calls, [], "no DELETE on the first (device-only) yes");
        assert.deepEqual(await one.cached(), { list: ["a"], sessions: ["a"] });
      } else {
        assert.deepEqual(outcome, { kind: "removed", ids: ["a"], where: "relay", cacheFailed: false });
        assert.deepEqual(one.calls, ["DELETE /api/v1/app/sessions/a"]);
      }
    }
  });

  it("1: back online during the confirm: nothing goes out, said as such; gone meanwhile: nothing", async () => {
    let one!: Awaited<ReturnType<typeof device>>;
    one = await device([row("a", false)], { confirm: async () => ((one.state.list = live(row("a", true))), true) });
    assert.deepEqual(await one.remover.removeOne("a"), { kind: "online" });
    assert.deepEqual(one.calls, []);
    let two!: Awaited<ReturnType<typeof device>>;
    two = await device([row("a", false)], { confirm: async () => ((two.state.list = live()), true) });
    assert.deepEqual(await two.remover.removeOne("a"), { kind: "nothing" });
    assert.deepEqual(two.calls, []);
  });

  it("2: a cache-only row whose storage removal fails stays, with a failure toast", async () => {
    const one = await device([row("a", false)], { storageFails: true });
    one.state.list = { ...one.state.list, cachedAt: T0, error: "network" };
    const outcome = await one.remover.removeOne("a");
    assert.deepEqual(outcome, { kind: "failed", storage: true });
    assert.deepEqual(one.shown(), ["a"]);
    assert.ok(one.state.sessions.has("a"));
    assert.deepEqual(removeToast(outcome, "T a"), { text: "Couldn't remove T a from this device's storage. Try again.", tone: "error" });
  });

  it("2: the relay removed it (204) but storage failed: removed, and a separate note about the cache", async () => {
    const one = await device([row("a", false)], { storageFails: true });
    const outcome = await one.remover.removeOne("a");
    assert.deepEqual(outcome, { kind: "removed", ids: ["a"], where: "relay", cacheFailed: true });
    assert.deepEqual(one.shown(), [], "the relay has it no more: gone from the app");
    assert.deepEqual(removeToast(outcome, "T a"), { text: "Removed T a. This device's cached copy couldn't be cleared: Settings › Clear cache.", tone: "warning" });
    const bulk = await device([row("a", false)], { storageFails: true, fetch: respond(200, { removed: ["a"] }) });
    const cleared = await bulk.remover.clearOffline();
    assert.deepEqual(cleared, { kind: "removed", ids: ["a"], where: "relay", cacheFailed: true });
    assert.deepEqual(clearToast(cleared), { text: "Removed 1 offline session. This device's cached copy couldn't be cleared: Settings › Clear cache.", tone: "warning" });
  });

  it("3: Clear offline prunes every route on a removed session (a child, its budget's Settings above it); Back never opens one", async () => {
    const stack: Route[] = [
      { view: "tabs", tab: "feed", feedSession: "a" }, { view: "session", id: "a", seg: "children" }, { view: "child", id: "a", child: "api" },
      { view: "session", id: "c", seg: "lead" }, { view: "settings" },
    ];
    const one = await device([row("a", false), row("b", false), row("c", true)], { fetch: respond(200, { removed: ["a", "b"] }), stack });
    await one.remover.clearOffline();
    assert.deepEqual(one.state.stack, [{ view: "tabs", tab: "feed" }, { view: "session", id: "c", seg: "lead" }, { view: "settings" }]);
    // Back, all the way: no route names a removed session.
    while (one.state.stack.length) {
      const route = one.state.stack.pop()!;
      assert.ok(!("id" in route) || !["a", "b"].includes(route.id), JSON.stringify(route));
    }
    // The single Remove prunes the same way; a stack left empty gets the Sessions tab.
    const two = await device([row("a", false)], { stack: [{ view: "session", id: "a", seg: "children" }] });
    await two.remover.removeOne("a");
    assert.deepEqual(two.state.stack, [{ view: "tabs", tab: "sessions" }]);
  });

  it("4: one removal at a time, single or bulk, the confirm included", async () => {
    let release!: (ok: boolean) => void;
    const one = await device([row("a", false), row("b", false)], { confirm: () => new Promise((resolve) => (release = resolve)), fetch: respond(200, { removed: ["a", "b"] }) });
    const first = one.remover.removeOne("a");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(one.remover.current, "a");
    assert.deepEqual(await one.remover.clearOffline(), { kind: "busy" });
    assert.deepEqual(await one.remover.removeOne("b"), { kind: "busy" });
    release(false);
    assert.deepEqual(await first, { kind: "declined" });
    assert.equal(one.remover.current, undefined);
    const bulk = one.remover.clearOffline();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(one.remover.current, "*");
    assert.deepEqual(await one.remover.removeOne("a"), { kind: "busy" });
    release(true);
    assert.equal((await bulk).kind, "removed");
    assert.deepEqual(one.confirms.length, 2, "a busy one asks nothing");
    assert.deepEqual(removeToast({ kind: "busy" }, "T a")?.tone, "error");
  });

  it("4: the bulk toast never says a session came back online: it says what the relay removed", () => {
    const toast = (ids: string[]) => clearToast({ kind: "removed", ids, where: "relay", cacheFailed: false } as RemoveOutcome)!.text;
    assert.equal(toast(["a"]), "Removed 1 offline session.");
    assert.equal(toast(["a", "b"]), "Removed 2 offline sessions.");
    assert.equal(toast([]), "No session was offline any more: nothing removed.");
    for (const ids of [[], ["a"], ["a", "b"]]) assert.doesNotMatch(toast(ids), /online: kept|came back/);
    assert.deepEqual(clearToast({ kind: "failed" }), { text: "Couldn't clear the offline sessions. Try again.", tone: "error" });
  });

  it("Clear offline asks again when the offline count changed under the confirm; none left: nothing goes out", async () => {
    let one!: Awaited<ReturnType<typeof device>>;
    one = await device([row("a", false), row("b", true)], {
      fetch: respond(200, { removed: ["a", "b"] }),
      confirm: async () => ((one.confirms.length === 1 && (one.state.list = live(row("a", false), row("b", false)))), true),
    });
    await one.remover.clearOffline();
    assert.deepEqual(one.confirms, ["Remove the offline session? Any whose Pi comes back shows up again.", "Remove the 2 offline sessions? Any whose Pi comes back shows up again."]);
    let two!: Awaited<ReturnType<typeof device>>;
    two = await device([row("a", false)], { confirm: async () => ((two.state.list = live(row("a", true))), true) });
    assert.deepEqual(await two.remover.clearOffline(), { kind: "nothing" });
    assert.deepEqual(two.calls, []);
  });
});

describe("MA-19: the app's wiring (source)", () => {
  it("rows, the offline banner and Settings use the rules above; one Remover; a plain confirm, not the guard", () => {
    const sessions = webModule("screens/sessions.ts");
    const settings = webModule("screens/settings.ts");
    assert.match(sessions, /removeKind\(state\.list, card\.id\)/);
    assert.match(sessions, /remove && removeButton\(card\.id, `Remove \$\{card\.title\}/);
    assert.match(sessions, /remover\.removeOne\(id\)/);
    const parts = webModule("ui/parts.ts");
    assert.match(parts, /"data-act": "remove-session", "data-id": id, disabled: !!remover\.current, "aria-label": label/);
    // The session screen's offline banners: Pi offline (health) and the plain one, offline in the live list only.
    assert.match(parts, /now\.reason === "pi" && id && removeKind\(state\.list, id\) === "relay" && removeButton\(/);
    assert.match(parts, /removeKind\(state\.list, id\) === "relay" && removeButton\(id, `Remove \$\{summary\.title\}`\)/);
    assert.match(settings, /offlineIds\(state\.list\)/);
    assert.match(settings, /`Clear offline \(\$\{offline\.length\}\)`/);
    assert.match(settings, /remover\.clearOffline\(\)/);
    const data = webModule("data.ts");
    assert.match(data, /export const remover = new Remover\(\{/);
    assert.match(data, /confirm: confirmAsk,/);
    assert.match(data, /drop: \(ids\) => \{/);
    assert.doesNotMatch(data + sessions + settings, /guard\(/);
    assert.match(webModule("app.ts"), /\.\.\.sessionsHandlers,/);
  });
});
