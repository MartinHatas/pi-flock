// MA-9: switches and the review gate from the phone. A `setting {name, value}` action, allowlisted on both sides, applied
// by Pi through the same setters as `/fl`, read back from the snapshot (never assumed), pushed at once, audited.
import { createMockExtensionApi } from "./helpers.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { actionOf, actionProblem, SETTING_VALUES, type QueuedAction } from "../miniapp/shared/snapshot.ts";
import { runAction, type ActionHost } from "../pi-extension/telegram/miniapp-actions.ts";
import type { RemoteActions } from "../pi-extension/telegram/consumer.ts";
import type { AuditInput } from "../pi-extension/telegram/remote-audit.ts";
import { MiniAppPusher } from "../pi-extension/telegram/miniapp.ts";
import { flockSettingsView, settingConfirmText } from "../miniapp/web/model.ts";
import { snapshot as fixtureSnapshot } from "./miniapp-fixtures.ts";
import { until } from "./telegram-fake.ts";

const USER = 42;
const action = (body: Record<string, unknown>, userId = USER): QueuedAction => ({ id: "00000000-0000-4000-8000-000000000001", userId, queuedAt: 0, ...body } as QueuedAction);

describe("MA-9: the relay checks a setting's shape", () => {
  it("each allowlisted name and value passes with only its fields; anything else is refused with why", () => {
    for (const [name, values] of Object.entries(SETTING_VALUES)) for (const value of values) assert.equal(actionProblem({ id: "abcdefgh-1", kind: "setting", name, value }), undefined, `${name}=${value}`);
    assert.deepEqual(actionOf({ id: "abcdefgh-1", kind: "setting", name: "review", value: "auto", extra: 1 }), { id: "abcdefgh-1", kind: "setting", name: "review", value: "auto" });
    assert.match(actionProblem({ id: "abcdefgh-1", kind: "setting", name: "delegate", value: "off" })!, /name must be one of/);
    assert.match(actionProblem({ id: "abcdefgh-1", kind: "setting", name: "rounds", value: "10" })!, /rounds must be one of 1, 2/);
    assert.match(actionProblem({ id: "abcdefgh-1", kind: "setting", name: "review", value: "sometimes" })!, /review must be one of off, ask, auto, always/);
    assert.match(actionProblem({ id: "abcdefgh-1", kind: "setting", name: "emoji", value: true })!, /emoji must be one of on, off/);
    assert.deepEqual(SETTING_VALUES.rounds, ["1", "2", "3", "4", "5", "6", "7", "8", "9", "unlimited"]);
  });
});

describe("MA-9: Pi applies a setting through /fl's own setters, reads it back, and says so", () => {
  async function lead() {
    const pi = createMockExtensionApi();
    let active = ["subagent"];
    pi.api.getActiveTools = () => active;
    pi.api.setActiveTools = (tools: string[]) => { active = tools; };
    const entries: Array<[string, any]> = [];
    pi.api.appendEntry = (type: string, data: any) => void entries.push([type, data]);
    const index = await import("../pi-extension/subagents/index.ts");
    index.default(pi.api);
    pi.startSession();
    const notes: string[] = [];
    const ctx: any = { ...pi.lead.ctx, hasUI: true, ui: { ...pi.lead.ctx.ui, notify: (text: string) => void notes.push(text), confirm: async () => true, setWidget() {}, setStatus() {} } };
    const remote = index.__test__.telegramRemote()!(ctx);
    const switches = () => index.__test__.miniAppSnapshot()!(ctx).switches;
    const flock = pi.registeredCommands.find((command: any) => command.name === "flock");
    return { pi, remote, switches, entries, notes, ctx, flock };
  }

  it("each name: the snapshot reads the new value back; the same saved settings entry as /fl; already when it is so", async () => {
    const { pi, remote, switches, entries, notes } = await lead();
    const saved = () => entries.filter(([type]) => type === "flock-settings").at(-1)?.[1];
    assert.deepEqual(remote.setting!("autospawn", "on"), { status: "done", message: "✓ autospawn on" });
    assert.equal(switches().autospawn, true);
    assert.equal(saved().autospawn, true, "saved as /fl saves it");
    assert.ok(notes.some((note) => /^Autospawn on: /.test(note)), "the setter's own notice in the TUI");
    assert.deepEqual(remote.setting!("autoclose", "on"), { status: "done", message: "✓ autoclose on" });
    assert.equal(switches().autoclose, true);
    assert.deepEqual(remote.setting!("review", "always"), { status: "done", message: "✓ review always" });
    assert.equal(switches().review, "always");
    assert.deepEqual(remote.setting!("rounds", "unlimited"), { status: "done", message: "✓ rounds unlimited" });
    assert.equal(switches().rounds, "unlimited");
    assert.deepEqual(remote.setting!("rounds", "3"), { status: "done", message: "✓ rounds 3" });
    assert.equal(switches().rounds, "3");
    const other = switches().emoji ? "off" : "on";
    assert.deepEqual(remote.setting!("emoji", other), { status: "done", message: `✓ emoji ${other}` });
    assert.equal(switches().emoji, other === "on");
    assert.deepEqual(remote.setting!("emoji", other), { status: "already", message: `emoji is already ${other}` });
    remote.setting!("emoji", other === "on" ? "off" : "on");
    // Outside the allowlist: refused, nothing changed (the relay checks too; Pi never trusts it).
    assert.equal(remote.setting!("rounds", "0").status, "rejected");
    assert.equal(remote.setting!("delegate", "off").status, "rejected");
    assert.equal(switches().rounds, "3");
    pi.api.setActiveTools([]);
    pi.fire("session_shutdown", { reason: "reload" });
  });

  it("refused as /fl refuses it (flock off: autospawn, review, rounds); telegram off goes after the result (`after`)", async () => {
    const { pi, remote, switches, flock, ctx } = await lead();
    await flock.handler("off", ctx);
    const refused = remote.setting!("autospawn", "on");
    assert.deepEqual([refused.status, refused.message], ["rejected", "Autospawn requires flock mode in the parent pane."]);
    assert.equal(switches().autospawn, false);
    assert.equal(remote.setting!("rounds", "2").status, "rejected");
    assert.equal(remote.setting!("autoclose", "on").status, "done", "autoclose needs no flock mode");
    const off = remote.setting!("telegram", "off");
    assert.equal(off.status, "done");
    assert.match(off.message, /stops publishing/);
    assert.equal(typeof off.after, "function", "run once its result is posted");
    pi.fire("session_shutdown", { reason: "reload" });
  });
});

describe("MA-9: runAction audits it; the pusher posts the result, pushes at once, then runs `after`", () => {
  it("audit target `<name>=<value>`; a bad value never reaches the setter", async () => {
    const audits: AuditInput[] = [];
    const calls: string[] = [];
    const remote: RemoteActions = {
      steer: () => {}, order: () => undefined, answer: () => "unknown", stop: () => ({ status: "done", message: "" }),
      status: () => "", children: () => "", goal: () => "", detail: () => undefined, diff: async () => ({ error: "" }),
      audit: (entry) => void audits.push(entry),
      setting: (name, value) => (calls.push(`${name}=${value}`), { status: "done", message: `✓ ${name} ${value}` }),
    };
    const host: ActionHost = { remote, pairedUserId: () => USER, live: () => true, choices: () => undefined, settled: () => undefined };
    assert.deepEqual(await runAction(action({ kind: "setting", name: "review", value: "off" }), host), { status: "done", message: "✓ review off" });
    assert.deepEqual(audits.map((entry) => [entry.action, entry.target, entry.result]), [["setting", "review=off", "done"]]);
    assert.equal((await runAction(action({ kind: "setting", name: "review", value: "never" }), host)).status, "rejected");
    assert.deepEqual(calls, ["review=off"]);
  });

  it("the pusher: result, then the snapshot at once (past the throttle), then `after`", async () => {
    const log: string[] = [];
    let served = false;
    const fetch = (async (url: string | URL, init?: RequestInit) => {
      const path = String(url);
      if (path.includes("/actions?wait=")) {
        if (served) return new Promise((resolve) => setTimeout(() => resolve(new Response(JSON.stringify({ actions: [] }), { status: 200 })), 50));
        served = true;
        return new Response(JSON.stringify({ actions: [action({ kind: "setting", name: "telegram", value: "off" })] }), { status: 200 });
      }
      log.push(path.includes("/result") ? "result" : `${init?.method} snapshot`);
      return new Response(null, { status: 204 });
    }) as typeof globalThis.fetch;
    let n = 0;
    const pusher = new MiniAppPusher({
      url: "http://127.0.0.1:9", sessionId: "lead-1", active: () => true, build: () => fixtureSnapshot("lead-1", { unread: n++ }), secret: async () => "relay-secret-for-tests-0123456789", fetch, everyMs: 60_000, keepaliveMs: 60_000,
      actions: { run: () => ({ status: "done", message: "✓ telegram off", after: () => void log.push("after") }), waitSec: 1 },
    });
    pusher.start();
    await until(() => log.includes("after"), 3_000, "after");
    pusher.stop();
    assert.deepEqual(log.slice(log.indexOf("result")), ["result", "PUT snapshot", "after"]);
  });
});

describe("MA-9: the app's Settings › Flock", () => {
  const snap = (switches: Record<string, unknown>) => fixtureSnapshot("s1", { switches: { flock: true, autospawn: false, autoclose: true, review: "ask", telegram: "on", rounds: "2", emoji: true, ...switches } as any });

  it("renders the snapshot's values, never assumed; flock off disables what needs it", () => {
    const rows = flockSettingsView(snap({}));
    assert.deepEqual(rows.map((row) => [row.name, row.value]), [["autospawn", "off"], ["autoclose", "on"], ["review", "ask"], ["rounds", "2"], ["emoji", "on"], ["telegram", "on"]]);
    assert.deepEqual(rows.find((row) => row.name === "review")!.options, ["off", "ask", "auto", "always"]);
    assert.ok(rows.every((row) => !row.disabled));
    const off = flockSettingsView(snap({ flock: false }));
    assert.deepEqual(off.filter((row) => row.disabled).map((row) => row.name), ["autospawn", "review", "rounds"]);
    assert.match(off.find((row) => row.name === "review")!.disabled!, /flock is off/);
    // An older Pi (no rounds, no emoji): unknown, not a guess.
    const old = flockSettingsView(fixtureSnapshot("s1"));
    assert.equal(old.find((row) => row.name === "rounds")!.value, undefined);
    assert.equal(old.find((row) => row.name === "emoji")!.value, undefined);
  });

  it("each change has a confirm; review off and telegram off warn", () => {
    assert.equal(settingConfirmText("autoclose", "on", "TG-7 · pi-flock"), "Turn autoclose on for TG-7 · pi-flock? A child then closes once it reports done.");
    assert.match(settingConfirmText("review", "off", "TG-7"), /^Set review to off for TG-7\?[\s\S]*⚠️ Done work reaches the lead unreviewed\.$/);
    assert.match(settingConfirmText("telegram", "off", "TG-7"), /⚠️ This session stops publishing: the app loses its live updates and actions until \/fl telegram on in the lead\.$/);
    assert.match(settingConfirmText("rounds", "unlimited", "TG-7"), /^Set review rounds to unlimited for TG-7\?/);
    assert.ok(settingConfirmText("telegram", "off", "x".repeat(300)).length <= 256);
    assert.match(settingConfirmText("telegram", "off", "x".repeat(300)), /⚠️ This session stops publishing/);
  });
});

describe("rv-54: telegram off lands whole; a stopped session takes no actions; Retry asks again; any rounds show", () => {
  type Log = string[];
  /** A relay double: PUTs (optionally held), result POSTs (optionally failing), and what each PUT carried. */
  function relayDouble(opts: { holdPut?: (n: number) => boolean; resultFails?: boolean; hangFinal?: boolean }) {
    const log: Log = [];
    const bodies: any[] = [];
    let puts = 0;
    let served = false;
    const held: Array<() => void> = [];
    const fetch = (async (url: string | URL, init?: RequestInit) => {
      const path = String(url);
      if (path.includes("/actions?wait=")) {
        if (served) return new Promise((resolve) => setTimeout(() => resolve(new Response(JSON.stringify({ actions: [] }), { status: 200 })), 50));
        served = true;
        // The setting arrives while a snapshot PUT is still on its way.
        await new Promise((resolve) => setTimeout(resolve, 30));
        return new Response(JSON.stringify({ actions: [action({ kind: "setting", name: "telegram", value: "off" })] }), { status: 200 });
      }
      if (path.includes("/result")) {
        log.push("result");
        return new Response(null, { status: opts.resultFails ? 500 : 204 });
      }
      const n = ++puts;
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      log.push(`PUT ${n} sent${body.accepting === false ? " (final)" : ""}`);
      if (opts.holdPut?.(n) || (opts.hangFinal && body.accepting === false)) {
        await new Promise<void>((resolve, reject) => {
          held.push(resolve);
          init?.signal?.addEventListener("abort", () => (log.push(`PUT ${n} aborted`), reject(new Error("aborted"))));
        });
      }
      log.push(`PUT ${n} landed`);
      return new Response(null, { status: 204 });
    }) as typeof globalThis.fetch;
    return { log, bodies, fetch, release: () => held.splice(0).forEach((resolve) => resolve()) };
  }
  const final = (snapshot: any) => ({ ...snapshot, switches: { ...snapshot.switches, telegram: "off" }, accepting: false });
  function pusherWith(relay: ReturnType<typeof relayDouble>, log: Log, quitMs?: number) {
    let n = 0;
    return new MiniAppPusher({
      url: "http://127.0.0.1:9", sessionId: "lead-1", active: () => true, build: () => fixtureSnapshot("lead-1", { unread: n++ }), secret: async () => "relay-secret-for-tests-0123456789", fetch: relay.fetch,
      everyMs: 0, keepaliveMs: 60_000, ...(quitMs ? { quitMs, deleteReserveMs: 0 } : {}),
      actions: { run: () => ({ status: "done", message: "✓ telegram off", after: () => void log.push("after"), final }), waitSec: 1 },
    });
  }

  it("1+2: the result acked, the PUT on its way landed, then the final snapshot (off, accepting:false), then `after`", async () => {
    const relay = relayDouble({ holdPut: (n) => n === 1 });
    const pusher = pusherWith(relay, relay.log);
    pusher.start();
    await until(() => relay.log.includes("result"), 3_000, "the result");
    setTimeout(() => relay.release(), 100);
    await until(() => relay.log.includes("after"), 3_000, "after");
    pusher.stop();
    const tail = relay.log.slice(relay.log.indexOf("result"));
    assert.ok(tail.indexOf("PUT 1 landed") < tail.findIndex((line) => line.endsWith("(final)")), relay.log.join(" | "));
    assert.deepEqual(tail.slice(-3), [tail.at(-3)!, tail.at(-2)!, "after"]);
    assert.match(tail.at(-3)!, /\(final\)$/);
    assert.match(tail.at(-2)!, /landed$/);
    const last = relay.bodies.at(-1);
    assert.deepEqual([last.switches.telegram, last.accepting], ["off", false]);
  });

  it("1: bounded: a relay that hangs the final PUT still gets `after` within the deadline; a result that wasn't acked runs nothing", async () => {
    const hung = relayDouble({ hangFinal: true });
    const pusher = pusherWith(hung, hung.log, 400);
    const started = Date.now();
    pusher.start();
    await until(() => hung.log.includes("after"), 3_000, "after");
    pusher.stop();
    assert.ok(Date.now() - started < 1_500, `${Date.now() - started} ms`);
    assert.ok(hung.log.some((line) => /aborted$/.test(line)), hung.log.join(" | "));
    const failing = relayDouble({ resultFails: true });
    const other = pusherWith(failing, failing.log);
    other.start();
    await until(() => failing.log.includes("result"), 3_000, "the result");
    await new Promise((resolve) => setTimeout(resolve, 300));
    other.stop();
    assert.ok(!failing.log.includes("after"), "not acked: telegram stays on (the action then expires in the app)");
  });

  it("2: Pi's telegram off: the final state it hands the pusher says off and takes no actions", async () => {
    const pi = createMockExtensionApi();
    pi.api.getActiveTools = () => ["subagent"];
    const index = await import("../pi-extension/subagents/index.ts");
    index.default(pi.api);
    pi.startSession();
    const ctx: any = { ...pi.lead.ctx, hasUI: true };
    const off = index.__test__.telegramRemote()!(ctx).setting!("telegram", "off");
    const snap = index.__test__.miniAppSnapshot()!(ctx);
    const last = off.final!(snap);
    assert.deepEqual([last.switches.telegram, last.accepting], ["off", false]);
    pi.fire("session_shutdown", { reason: "reload" });
  });

  it("2: the relay refuses actions (409) while the session's snapshot takes none; a later one taking them again lifts it", async () => {
    const { createHash } = await import("node:crypto");
    const { createRelay } = await import("../miniapp/relay/server.ts");
    const { BOT_ID, initData, publicKey, T0 } = await import("./miniapp-fixtures.ts");
    const SECRET = "s3cr3t-relay-token";
    const relay = createRelay({ secretSha256: createHash("sha256").update(SECRET).digest("hex"), botId: BOT_ID, allowedUserId: USER, publicKey, now: () => T0, log: () => {}, sweepMs: 60_000 });
    await new Promise<void>((resolve) => relay.server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(relay.server.address() as import("node:net").AddressInfo).port}`;
    try {
      const put = (body: object) => fetch(`${base}/api/v1/pi/sessions/lead-1`, { method: "PUT", headers: { authorization: `Bearer ${SECRET}` }, body: JSON.stringify(body) });
      const act = (id: string) => fetch(`${base}/api/v1/app/sessions/lead-1/actions`, { method: "POST", headers: { "x-telegram-init-data": initData({ authDate: Math.floor(T0 / 1000) - 60 }), "content-type": "application/json" }, body: JSON.stringify({ id, kind: "stop" }) });
      assert.equal((await put({ ...fixtureSnapshot("lead-1"), accepting: false })).status, 204);
      const refused = await act("00000000-0000-4000-8000-000000000001");
      assert.equal(refused.status, 409);
      assert.deepEqual(await refused.json(), { error: "this session stopped publishing" });
      assert.equal((await put(fixtureSnapshot("lead-1", { unread: 3 }))).status, 204);
      assert.equal((await act("00000000-0000-4000-8000-000000000002")).status, 202);
    } finally {
      await relay.close();
    }
  });

  it("2: the app: a session that stopped publishing is read-only, says how to turn it on, and never offers On", async () => {
    const { actBlocked, composeView } = await import("../miniapp/web/model.ts");
    const stopped = fixtureSnapshot("s1", { accepting: false, switches: { flock: true, autospawn: false, autoclose: true, review: "ask", telegram: "off", rounds: "2", emoji: true } } as any);
    const rows = flockSettingsView(stopped);
    assert.ok(rows.every((row) => row.disabled === "Publishing is off: turn it on in the TUI with /fl telegram on"), JSON.stringify(rows.map((row) => row.disabled)));
    assert.equal(rows.find((row) => row.name === "telegram")!.value, "off");
    assert.equal(actBlocked(true, true, false), "Publishing is off: turn it on in the TUI with /fl telegram on");
    assert.equal(composeView({ kind: "steer" }, "hi", { online: true, network: true, accepting: false }).canSend, false);
    // An online snapshot that says off (no publisher to serve it): the same.
    const off = flockSettingsView(fixtureSnapshot("s1", { switches: { flock: true, autospawn: false, autoclose: true, review: "ask", telegram: "off" } }));
    assert.equal(off.find((row) => row.name === "telegram")!.disabled, "Publishing is off: turn it on in the TUI with /fl telegram on");
  });

  it("3: Retry of a setting asks its first confirm again, warning and all (a confirm, no second factor)", async () => {
    const { retryCheck } = await import("../miniapp/web/guard.ts");
    const asked: string[] = [];
    const original = { confirm: settingConfirmText("review", "off", "TG-7"), reason: "review off" };
    const passed = await retryCheck({ kind: "setting", name: "review", value: "off" }, { said: "review off", guard: original }, {
      confirm: async (text) => (asked.push(text), true), guard: async () => { throw new Error("no second factor for settings"); },
    });
    assert.equal(passed, true);
    assert.equal(asked.length, 1);
    assert.match(asked[0], /^Try again\? Set review to off for TG-7\?[\s\S]*⚠️ Done work reaches the lead unreviewed\.$/);
    assert.equal(await retryCheck({ kind: "setting", name: "review", value: "off" }, { said: "review off", guard: original }, { confirm: async () => false, guard: async () => true }), false);
    // Other kinds keep the guard.
    let guarded = "";
    await retryCheck({ kind: "stop" }, { said: "stop" }, { confirm: async () => true, guard: async (kind) => ((guarded = kind), true) });
    assert.equal(guarded, "stop");
  });

  it("4: a cap set in the TUI beyond the app's choices (rounds 10) still shows", () => {
    const row = flockSettingsView(fixtureSnapshot("s1", { switches: { flock: true, autospawn: false, autoclose: true, review: "ask", telegram: "on", rounds: "10" } as any })).find((item) => item.name === "rounds")!;
    assert.equal(row.value, "10");
    assert.equal(row.current, "now 10 (set in the TUI)");
  });
});
