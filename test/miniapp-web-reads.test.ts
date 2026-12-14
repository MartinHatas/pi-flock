// wo-4: the app's reads from the relay (miniapp/web/actions.ts RelayReader) stay within its per-user GET limit when the
// app opens: identical reads in flight share one request, session details go at most 3 at a time, only the sessions
// on screen load eagerly (model.ts sessionsToLoad), and a 429 is asked again after its Retry-After (else a backoff)
// for up to 10 s before it is an error.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createRelay } from "../miniapp/relay/server.ts";
import type { SessionSummary } from "../miniapp/shared/snapshot.ts";
import { RelayReader } from "../miniapp/web/actions.ts";
import { sessionsToLoad, type Route } from "../miniapp/web/model.ts";
import { BOT_ID, initData, publicKey, snapshot, USER } from "./miniapp-fixtures.ts";

const SECRET = "relay-secret-for-the-reader-test";
const row = (sessionId: string, over: Partial<SessionSummary> = {}): SessionSummary => ({ sessionId, title: sessionId, online: true, updatedAt: 0, unread: 0, needsYou: 0, ...over } as SessionSummary);
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });

describe("wo-4: opening the app against the real relay", () => {
  let relay: ReturnType<typeof createRelay>;
  let base: string;
  beforeEach(async () => {
    relay = createRelay({ secretSha256: createHash("sha256").update(SECRET).digest("hex"), botId: BOT_ID, allowedUserId: USER, publicKey, webDir: tmpdir(), log: () => {} });
    await new Promise<void>((resolve) => relay.server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(relay.server.address() as AddressInfo).port}`;
    for (let i = 1; i <= 8; i++) {
      const id = `lead-${i}`;
      const put = await fetch(`${base}/api/v1/pi/sessions/${id}`, { method: "PUT", headers: { authorization: `Bearer ${SECRET}` }, body: JSON.stringify({ ...snapshot(id), updatedAt: Date.now(), ...(i > 2 ? { needsYou: [] } : {}) }) });
      assert.equal(put.status, 204);
    }
  });
  afterEach(() => relay.close());

  /** The app's open: a refresh at boot and one when the stream connects, at once (app.ts refresh). */
  async function open(route: Route) {
    const seen: Array<{ path: string; status: number }> = [];
    let inFlight = 0;
    let most = 0;
    const counted = (async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url).replace(/^.*\/api\/v1\/app\//, "");
      const detail = /^sessions\/[^/]+$/.test(path);
      if (detail) most = Math.max(most, ++inFlight);
      try {
        const response = await fetch(`${base}${String(url)}`, init);
        seen.push({ path, status: response.status });
        return response;
      } finally {
        if (detail) inFlight--;
      }
    }) as typeof globalThis.fetch;
    const reader = new RelayReader({ fetch: counted, headers: () => ({ "x-telegram-init-data": initData({ authDate: Math.floor(Date.now() / 1000) }) }) });
    const refresh = async () => {
      const list = await reader.read<SessionSummary[]>("sessions");
      assert.equal(list.kind, "ok");
      const rows = (list as { data: SessionSummary[] }).data;
      await Promise.all(sessionsToLoad(route, rows).map((id) => reader.read(`sessions/${encodeURIComponent(id)}`)));
    };
    await Promise.all([refresh(), refresh()]);
    return { seen, most };
  }

  it("8 sessions (2 need you), on the Sessions tab: one list GET, only the 2 with needs, no 429", async () => {
    const { seen, most } = await open({ view: "tabs", tab: "sessions" });
    assert.deepEqual(seen.filter((read) => read.path === "sessions").length, 1, "the two refreshes share one list GET");
    assert.deepEqual(seen.filter((read) => read.path !== "sessions").map((read) => read.path).sort(), ["sessions/lead-1", "sessions/lead-2"]);
    assert.ok(seen.every((read) => read.status === 200), JSON.stringify(seen));
    assert.ok(most <= 3);
  });

  it("8 sessions on the Feed (every online one shown): 9 GETs, at most 3 details at a time, within even the old 10/s", async () => {
    const { seen, most } = await open({ view: "tabs", tab: "feed" });
    assert.equal(seen.length, 9, JSON.stringify(seen));
    assert.ok(seen.every((read) => read.status === 200), JSON.stringify(seen));
    assert.ok(most <= 3, `at most 3 in flight (was ${most})`);
  });
});

describe("wo-4: the reader", () => {
  it("dedupes identical reads in flight (one request, the same answer); a later read asks again", async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const reader = new RelayReader({ headers: () => ({}), fetch: (async () => (calls++, await gate, json([{ sessionId: "a" }]))) as unknown as typeof fetch });
    const reads = [reader.read("sessions"), reader.read("sessions"), reader.read("sessions")];
    release();
    const answers = await Promise.all(reads);
    assert.equal(calls, 1);
    assert.ok(answers.every((answer) => answer === answers[0]) && answers[0].kind === "ok");
    await reader.read("sessions");
    assert.equal(calls, 2);
  });

  it("session details: at most 3 in flight; other reads aren't held back", async () => {
    let inFlight = 0;
    let most = 0;
    const reader = new RelayReader({ headers: () => ({}), fetch: (async (url: string) => {
      const detail = /sessions\/[^/]+$/.test(String(url));
      if (detail) most = Math.max(most, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (detail) inFlight--;
      return json({});
    }) as unknown as typeof fetch });
    await Promise.all([...Array.from({ length: 8 }, (_, i) => reader.read(`sessions/s${i}`)), reader.read("sessions"), reader.read("sessions/s0/artifacts/x")]);
    assert.equal(most, 3);
  });

  it("a 429 is asked again after its Retry-After (else a doubling backoff); one that lasts over 10 s is the error", async () => {
    let clock = 0;
    const waits: number[] = [];
    const sleep = async (ms: number) => void (waits.push(ms), (clock += ms));
    const answers = (list: Array<[number, Record<string, string>?]>) => {
      let i = 0;
      return (async () => {
        const [status, headers] = list[Math.min(i++, list.length - 1)];
        return status === 200 ? json({ ok: true }) : json({}, status, headers);
      }) as unknown as typeof fetch;
    };
    const withAfter = new RelayReader({ headers: () => ({}), now: () => clock, sleep, fetch: answers([[429, { "retry-after": "2" }], [429, { "retry-after": "2" }], [200]]) });
    assert.deepEqual(await withAfter.read("sessions/a"), { kind: "ok", data: { ok: true } });
    assert.deepEqual(waits, [2_000, 2_000], "the relay's Retry-After");
    waits.length = 0;
    const without = new RelayReader({ headers: () => ({}), now: () => clock, sleep, fetch: answers([[429], [429], [429], [200]]) });
    assert.equal((await without.read("sessions")).kind, "ok");
    assert.deepEqual(waits, [500, 1_000, 2_000], "a doubling backoff");
    waits.length = 0;
    const lasting = new RelayReader({ headers: () => ({}), now: () => clock, sleep, fetch: answers([[429, { "retry-after": "1" }]]) });
    assert.deepEqual(await lasting.read("sessions"), { kind: "error", status: 429, retryAfterMs: 1_000 });
    assert.ok(waits.reduce((sum, ms) => sum + ms, 0) <= 10_000, `gave up within 10 s (${waits})`);
    assert.ok(waits.length >= 3, "asked again meanwhile");
  });
});

describe("wo-4: the sessions on screen (model.ts sessionsToLoad)", () => {
  const rows = [row("a"), row("b", { needsYou: 2 }), row("c", { online: false }), row("d", { online: false, needsYou: 1 })];
  it("those that need you (the Needs tab, its badge), the opened one and a focused card; the Feed and Settings every online one; Remote actions all", () => {
    assert.deepEqual(sessionsToLoad({ view: "tabs", tab: "sessions" }, rows), ["b", "d"]);
    assert.deepEqual(sessionsToLoad({ view: "tabs", tab: "needs" }, rows), ["b", "d"]);
    assert.deepEqual(sessionsToLoad({ view: "session", id: "a", seg: "lead" }, rows), ["b", "d", "a"]);
    assert.deepEqual(sessionsToLoad({ view: "diff", id: "c", child: "api", commit: "abc" }, rows, "a"), ["b", "d", "a", "c"]);
    assert.deepEqual(sessionsToLoad({ view: "tabs", tab: "feed" }, rows), ["a", "b", "d"]);
    assert.deepEqual(sessionsToLoad({ view: "settings" }, rows), ["a", "b", "d"]);
    assert.deepEqual(sessionsToLoad({ view: "remote" }, rows), ["a", "b", "c", "d"]);
  });
});
