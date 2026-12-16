// MA-7: health and freshness. The relay says when it last heard from each Pi (`receivedAt`, keepalives included) and
// its own version; the snapshot says Pi's version, proto, model and context; the app turns them into a freshness chip, a
// stale banner with its likely reason, and Settings › Health. Plus the MA-6 leftover: Retry repeats the first confirm.
import { createMockExtensionApi } from "./helpers.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createRelay } from "../miniapp/relay/server.ts";
import { BOT_ID, initData, publicKey, snapshot, T0, USER } from "./miniapp-fixtures.ts";
import { buildSnapshot } from "../pi-extension/subagents/miniapp-snapshot.ts";
import { PACKAGE_VERSION, POLLER_PROTO } from "../pi-extension/telegram/poller.ts";
import { freshness, healthBanner, healthView, STALE_MS } from "../miniapp/web/model.ts";
import { retryTexts } from "../miniapp/web/guard.ts";
import { ActionClient } from "../miniapp/web/actions.ts";
import { webModule, webSource } from "./miniapp-web-source.ts";

describe("MA-7: the relay says when it last heard from Pi, and its version", () => {
  const SECRET = "s3cr3t-relay-token";
  let relay: ReturnType<typeof createRelay>;
  let base: string;
  let clock: number;
  const pi = (method: string, id: string, body?: unknown) =>
    fetch(`${base}/api/v1/pi/sessions/${id}`, { method, headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const app = (path: string) => fetch(`${base}/api/v1/app/${path}`, { headers: { "x-telegram-init-data": initData({ authDate: Math.floor(clock / 1000) - 60 }) } });
  beforeEach(async () => {
    clock = T0;
    relay = createRelay({ secretSha256: createHash("sha256").update(SECRET).digest("hex"), botId: BOT_ID, allowedUserId: USER, publicKey, now: () => clock, log: () => {}, sweepMs: 60_000, version: "rel-7" });
    await new Promise<void>((resolve) => relay.server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(relay.server.address() as AddressInfo).port}`;
  });
  afterEach(() => relay.close());

  it("the list and the session GET carry `receivedAt`, its age, and `relay.version`; a keepalive moves `receivedAt` and says so on the stream", async () => {
    const controller = new AbortController();
    const res = await fetch(`${base}/api/v1/app/events`, { headers: { "x-telegram-init-data": initData() }, signal: controller.signal });
    const reader = res.body!.getReader();
    let text = "";
    const events = () => text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
    const read = async (count: number) => {
      while (events().length < count) text += new TextDecoder().decode((await reader.read()).value);
    };
    await pi("PUT", "lead-1", snapshot("lead-1"));
    clock += 20_000;
    const [row] = await (await app("sessions")).json();
    assert.deepEqual([row.receivedAt, row.ageMs, row.relay], [T0, 20_000, { version: "rel-7" }]);
    const one = await (await app("sessions/lead-1")).json();
    assert.deepEqual([one.receivedAt, one.ageMs, one.relay], [T0, 20_000, { version: "rel-7" }]);
    const { receivedAt: _r, ageMs: _a, relay: _v, ...rest } = one;
    assert.deepEqual(rest, snapshot("lead-1"), "the snapshot as Pi sent it");
    // A keepalive (the same body): `receivedAt` moves, a light event (no refetch needed).
    clock += 10_000;
    await pi("PUT", "lead-1", snapshot("lead-1"));
    await read(2);
    assert.deepEqual(events(), [{ sessionId: "lead-1", updatedAt: T0, receivedAt: T0 }, { sessionId: "lead-1", updatedAt: T0, receivedAt: T0 + 30_000, keepalive: true }]);
    const [again] = await (await app("sessions")).json();
    assert.deepEqual([again.receivedAt, again.ageMs], [T0 + 30_000, 0]);
    controller.abort();
  });
});

describe("MA-7: the snapshot's `pi` block", () => {
  it("version and proto always; the lead's model and context % when Pi has them", async () => {
    const built = buildSnapshot({ sessionId: "s", title: "t", cwd: "/r", now: T0, panel: { flockOn: true, autoSpawn: false }, agents: [], phases: new Map(), events: [], unread: 0, waiting: [], pi: { version: "0.12.0", proto: 5, model: "claude-opus-5", contextPct: 42.6 } });
    assert.deepEqual(built.pi, { version: "0.12.0", proto: 5, model: "claude-opus-5", contextPct: 43 });
    const bare = buildSnapshot({ sessionId: "s", title: "t", cwd: "/r", now: T0, panel: { flockOn: true, autoSpawn: false }, agents: [], phases: new Map(), events: [], unread: 0, waiting: [], pi: { version: "0.12.0", proto: 5 } });
    assert.deepEqual(bare.pi, { version: "0.12.0", proto: 5 });
    const pi = createMockExtensionApi();
    const index = await import("../pi-extension/subagents/index.ts");
    index.default(pi.api);
    pi.startSession();
    const ctx = { ...pi.lead.ctx, model: { provider: "github-copilot", id: "claude-opus-5.5" }, getContextUsage: () => ({ tokens: 84_000, contextWindow: 200_000, percent: 42 }) };
    assert.deepEqual(index.__test__.miniAppSnapshot()!(ctx as any).pi, { version: PACKAGE_VERSION, proto: POLLER_PROTO, model: "claude-opus-5.5", contextPct: 42 });
    // Right after a compaction the usage is unknown: no percentage, not 0.
    const compacted = { ...ctx, getContextUsage: () => ({ tokens: null, contextWindow: 200_000, percent: null }) };
    assert.equal(index.__test__.miniAppSnapshot()!(compacted as any).pi!.contextPct, undefined);
    pi.fire("session_shutdown", { reason: "reload" });
  });
});

describe("MA-7: freshness, the stale banner, Health", () => {
  it("the chip: live under 45 s, its age up to 90 s, then stale; text as well as colour", () => {
    assert.deepEqual(freshness(0), { tone: "live", text: "live" });
    assert.deepEqual(freshness(44_999), { tone: "live", text: "live" });
    assert.deepEqual(freshness(52_000), { tone: "recent", text: "52 s" });
    assert.deepEqual(freshness(STALE_MS + 1), { tone: "stale", text: "stale 1 min" });
    assert.deepEqual(freshness(3 * 60_000 + 5_000), { tone: "stale", text: "stale 3 min" });
    assert.deepEqual(freshness(2 * 3600_000), { tone: "stale", text: "stale 2 h" });
    assert.equal(freshness(undefined), undefined, "unknown (an older relay): no chip");
  });

  it("the banner names the likely reason, with a Retry where the app can do something", () => {
    assert.equal(healthBanner({ network: true, live: "live", ageMs: 10_000, streamDownMs: 0 }), undefined);
    assert.deepEqual(healthBanner({ network: false, live: "offline", ageMs: 10_000, streamDownMs: 200_000 }), { reason: "relay", text: "Relay unreachable: showing the last data. Check your connection.", retry: "refresh" });
    assert.deepEqual(healthBanner({ network: true, live: "live", ageMs: 3 * 60_000, streamDownMs: 0 }), { reason: "pi", text: "Pi offline or the lead quit: no update for 3 min. /fl telegram on in the lead brings it back." });
    assert.deepEqual(healthBanner({ network: true, live: "polling", ageMs: 5_000, streamDownMs: STALE_MS + 1 }), { reason: "polling", text: "Updates paused: the live stream is down, polling every few seconds.", retry: "reconnect" });
    // Polling a moment (a stream reconnecting): no banner yet.
    assert.equal(healthBanner({ network: true, live: "polling", ageMs: 5_000, streamDownMs: 20_000 }), undefined);
    // The relay first: when it can't be reached, Pi's age says nothing.
    assert.equal(healthBanner({ network: false, live: "offline", ageMs: 10 * 60_000, streamDownMs: 0 })!.reason, "relay");
    // No age known (the list view, an older relay): only the app's own causes.
    assert.equal(healthBanner({ network: true, live: "live", streamDownMs: 0 }), undefined);
  });

  it("Health: relay and app versions, each Pi's version and proto (an older one: reload it), the stream, the last round-trip", () => {
    const rows = healthView({
      relayVersion: "rel-7", appBuild: "rel-7", live: "live", reconnects: 2, roundTrip: { ms: 840, said: "close db" },
      sessions: [{ title: "TG-7 · pi-flock", pi: { version: "0.12.0", proto: 5, model: "claude-opus-5.5", contextPct: 42 } }, { title: "DOCS-12", pi: { version: "0.11.0", proto: 4 } }, { title: "old", pi: undefined }],
    });
    const by = Object.fromEntries(rows.map((row) => [row.label, row]));
    assert.equal(by["Relay"].value, "rel-7");
    assert.equal(by["App"].value, "rel-7");
    assert.equal(by["Stream"].value, "live (SSE) · 2 reconnects");
    assert.equal(by["Last action"].value, "close db · 840 ms round-trip");
    assert.equal(by["TG-7 · pi-flock"].value, "pi-flock 0.12.0 · proto 5 · claude-opus-5.5 · 42% context");
    assert.equal(by["TG-7 · pi-flock"].hint, undefined);
    assert.equal(by["DOCS-12"].value, "pi-flock 0.11.0 · proto 4");
    assert.match(by["DOCS-12"].hint!, /Older than TG-7 · pi-flock's \(proto 5\): update pi-flock or \/reload that lead/);
    assert.equal(by["old"].value, "unknown (an older pi-flock)");
    // The app and its relay from different builds: reload the app.
    const stale = healthView({ relayVersion: "rel-8", appBuild: "rel-7", live: "polling", reconnects: 0, sessions: [] });
    const app = stale.find((row) => row.label === "App")!;
    assert.match(app.hint!, /reload the app/);
    assert.equal(stale.find((row) => row.label === "Stream")!.value, "polling (the stream is down)");
    assert.equal(stale.find((row) => row.label === "Last action")!.value, "none yet");
  });
});

describe("MA-6 leftover: Retry repeats the first confirm's context", () => {
  it("the original confirm (an unmerged branch, a stalled turn, the launch declined) comes back on Retry, under the guard", async () => {
    const original = { confirm: "Close db? Its pane and session close; the worktree stays.\n\n⚠️ db is stalled: closing ends its current turn.\n⚠️ fix/TG-7 is not merged", reason: "Close db" };
    const texts = retryTexts({ kind: "close", child: "db" }, "close db", original);
    assert.equal(texts.reason, "Close db");
    assert.match(texts.confirm, /^Try again\? /);
    assert.match(texts.confirm, /⚠️ db is stalled/);
    assert.match(texts.confirm, /⚠️ fix\/TG-7 is not merged/);
    assert.ok(texts.confirm.length <= 256);
    // Kept with the action: Retry hands it to the check.
    let down = true;
    const fetch = (async () => {
      if (down) throw new Error("offline");
      return new Response(JSON.stringify({ status: "queued" }), { status: 202 });
    }) as unknown as typeof globalThis.fetch;
    const client = new ActionClient({ fetch, headers: () => ({}), uuid: () => "id-9", onChange: () => {} });
    await client.send("k", "s1", { kind: "approve", ref: "launch-1", yes: false }, "decline", undefined, { confirm: "Decline this launch?\n\n🛂 Launch scout (researcher)?", reason: "Decline the launch" });
    down = false;
    let seen: { confirm: string; reason: string } | undefined;
    await client.retry("k", async (body, tracked) => ((seen = retryTexts(body, tracked.said, tracked.guard)), true));
    assert.match(seen!.confirm, /🛂 Launch scout \(researcher\)\?/);
    assert.equal(seen!.reason, "Decline the launch");
  });
});

describe("rv-51: the right cause, a whole warning, a recovery seen, one stream", () => {
  it("1: a relay that answers 502/503, times out or sends no JSON is unreachable (never `Pi offline`); 404, 401 and good JSON are not", async () => {
    const { relayGet } = await import("../miniapp/web/actions.ts");
    const answer = (status: number, body = "[]") => (async () => new Response(body, { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    for (const status of [502, 503, 500, 504]) assert.deepEqual(await relayGet(answer(status, "<html>Bad gateway</html>"), "sessions", {}), { kind: "unreachable" }, String(status));
    assert.deepEqual(await relayGet(answer(200, "<html>proxy page</html>"), "sessions", {}), { kind: "unreachable" }, "not JSON");
    const hang = ((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))) as unknown as typeof fetch;
    const started = Date.now();
    assert.deepEqual(await relayGet(hang, "sessions", {}, 50), { kind: "unreachable" }, "timeout");
    assert.ok(Date.now() - started < 1_000);
    assert.deepEqual(await relayGet((async () => { throw new TypeError("offline"); }) as unknown as typeof fetch, "sessions", {}), { kind: "unreachable" });
    assert.deepEqual(await relayGet(answer(404), "sessions/x", {}), { kind: "gone" });
    assert.deepEqual(await relayGet(answer(401), "sessions", {}), { kind: "denied" });
    assert.deepEqual(await relayGet(answer(429), "sessions", {}), { kind: "error", status: 429 }, "the relay answered: reachable");
    assert.deepEqual(await relayGet(answer(200, "[1]"), "sessions", {}), { kind: "ok", data: [1] });
    // What the banner then says, Pi's age notwithstanding.
    assert.equal(healthBanner({ network: false, live: "polling", ageMs: 10 * 60_000, streamDownMs: 0 })!.reason, "relay");
    // An action POST the same: a 503 is no connection.
    const states: boolean[] = [];
    const client = new ActionClient({ fetch: answer(503, "<html/>"), headers: () => ({}), uuid: () => "id-1", onChange: () => {}, onNetwork: (ok) => void states.push(ok) });
    await client.send("k", "s1", { kind: "stop" }, "stop");
    assert.deepEqual(states, [false]);
  });

  it("2: a close confirm fits with its Retry prefix: names are cut, the warnings never", async () => {
    const { closeConfirmText } = await import("../miniapp/web/model.ts");
    const child = { name: "n".repeat(80), profile: "repo", state: "stalled", label: "", elapsedSec: 1, questions: [], reviews: [], merged: false, branch: `feat/${"b".repeat(115)}` } as any;
    const first = closeConfirmText(child);
    assert.ok(first.length <= 256 - "Try again? ".length, `${first.length}`);
    assert.match(first, /is stalled: closing ends its current turn\.\n⚠️ .+ is not merged$/);
    const again = retryTexts({ kind: "close", child: child.name }, "close", { confirm: first, reason: "Close n" }).confirm;
    assert.ok(again.length <= 256);
    assert.match(again, /^Try again\? /);
    assert.match(again, /is stalled: closing ends its current turn\.\n⚠️ .+ is not merged$/, again);
    // Any other confirm that wouldn't fit with the prefix: the original as it was, never cut again.
    const long = `Decline this launch?\n\n${"x".repeat(234)}`;
    assert.equal(retryTexts({ kind: "approve", yes: false }, "decline", { confirm: long, reason: "Decline the launch" }).confirm, long);
  });

  it("3: Pi back after the 90 s mark is a change, not a keepalive (the list refreshes, actions come back), sweep or not", async () => {
    const SECRET = "s3cr3t-relay-token";
    let clock = T0;
    const relay = createRelay({ secretSha256: createHash("sha256").update(SECRET).digest("hex"), botId: BOT_ID, allowedUserId: USER, publicKey, now: () => clock, log: () => {}, sweepMs: 60 * 60_000, version: "rel-7" });
    await new Promise<void>((resolve) => relay.server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(relay.server.address() as AddressInfo).port}`;
    try {
      const put = () => fetch(`${base}/api/v1/pi/sessions/lead-1`, { method: "PUT", headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" }, body: JSON.stringify(snapshot("lead-1")) });
      const controller = new AbortController();
      const res = await fetch(`${base}/api/v1/app/events`, { headers: { "x-telegram-init-data": initData() }, signal: controller.signal });
      const reader = res.body!.getReader();
      let text = "";
      const events = () => text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
      const read = async (count: number) => {
        while (events().length < count) text += new TextDecoder().decode((await reader.read()).value);
      };
      await put();
      clock += 91_000; // past the mark, before any sweep
      await put();
      await read(2);
      assert.deepEqual(events()[1], { sessionId: "lead-1", updatedAt: T0, receivedAt: T0 + 91_000 }, "not a keepalive");
      controller.abort();
    } finally {
      await relay.close();
    }
    // And the app: a keepalive for a session its list has offline is a change all the same.
    const { keepaliveOnly } = await import("../miniapp/web/model.ts");
    const event = { sessionId: "lead-1", updatedAt: T0, receivedAt: T0, keepalive: true as const };
    assert.equal(keepaliveOnly(event, { online: true }), true);
    assert.equal(keepaliveOnly(event, { online: false }), false);
    assert.equal(keepaliveOnly(event, undefined), false, "not in the list yet");
    assert.equal(keepaliveOnly({ ...event, keepalive: undefined }, { online: true }), false);
  });

  it("4: one stream attempt at a time, however often Retry is tapped", async () => {
    const { oneAtATime } = await import("../miniapp/web/actions.ts");
    let runs = 0;
    let finish!: () => void;
    const connect = oneAtATime(() => (runs++, new Promise<void>((resolve) => (finish = resolve))));
    const first = connect();
    assert.equal(connect(), first);
    connect();
    assert.equal(runs, 1);
    finish();
    await first;
    void connect();
    assert.equal(runs, 2, "a new one once the last ended");
    finish();
    const source = webSource();
    // The stale banner's Retry is the shell's (app.ts), with the stream and connect logic.
    const shell = webModule("app.ts");
    const retry = shell.slice(shell.indexOf('"health-retry": (el)'), shell.indexOf('"health-retry": (el)') + 400);
    assert.match(retry, /reconnect\(\)/);
    assert.doesNotMatch(source, /setTimeout\(\(\) => void connect\(\)/, "every (re)connect goes through the single one");
  });
});
