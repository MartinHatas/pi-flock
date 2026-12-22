// MA-12: what rings. Per kind (child-question, lead-question, approval, gate, lead-reply, events): ring, silent or off
// (approval and gate never off); quiet hours in an IANA zone turn a ring silent. Stored on Pi (`flock-notify`), changed
// by a `notify` action (relay: shape; Pi: values), shown in the snapshot, applied by the TG-4 publisher at each send.
import { createMockExtensionApi } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { actionOf, actionProblem, type QueuedAction } from "../miniapp/shared/snapshot.ts";
import { DEFAULT_NOTIFY, effectiveMode, inQuiet, notifyChangeProblem, parseNotify, type NotifyKind, type NotifyMode, type NotifySettings } from "../miniapp/shared/notify.ts";
import { runAction, type ActionHost } from "../pi-extension/telegram/miniapp-actions.ts";
import type { RemoteActions } from "../pi-extension/telegram/consumer.ts";
import type { AuditInput } from "../pi-extension/telegram/remote-audit.ts";
import { Publisher } from "../pi-extension/telegram/publisher.ts";
import { notifyConfirmText, notifyView, quietDraft } from "../miniapp/web/model.ts";
import { retryCheck } from "../miniapp/web/guard.ts";
import { snapshot as fixtureSnapshot } from "./miniapp-fixtures.ts";
import { until } from "./telegram-fake.ts";

const USER = 42;
const ID = "abcdefgh-1";
const action = (body: Record<string, unknown>): QueuedAction => ({ id: "00000000-0000-4000-8000-000000000001", userId: USER, queuedAt: 0, ...body } as QueuedAction);
const PRAGUE = { start: "22:00", end: "07:30", tz: "Europe/Prague" };

describe("MA-12: the relay checks a notify action's shape", () => {
  it("type + mode, or quiet (hours or null): exactly one; only its fields go on", () => {
    assert.equal(actionProblem({ id: ID, kind: "notify", type: "events", mode: "off" }), undefined);
    assert.equal(actionProblem({ id: ID, kind: "notify", type: "approval", mode: "off" }), undefined, "the shape is fine; Pi refuses it");
    assert.equal(actionProblem({ id: ID, kind: "notify", quiet: PRAGUE }), undefined);
    assert.equal(actionProblem({ id: ID, kind: "notify", quiet: null }), undefined);
    assert.deepEqual(actionOf({ id: ID, kind: "notify", type: "gate", mode: "silent", extra: 1 }), { id: ID, kind: "notify", type: "gate", mode: "silent" });
    assert.deepEqual(actionOf({ id: ID, kind: "notify", quiet: { ...PRAGUE, extra: 1 } }), { id: ID, kind: "notify", quiet: PRAGUE });
    assert.deepEqual(actionOf({ id: ID, kind: "notify", quiet: null }), { id: ID, kind: "notify", quiet: null });
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{}, /type and mode, or quiet/],
      [{ type: "events", mode: "ring", quiet: null }, /type and mode, or quiet/],
      [{ type: "reports", mode: "ring" }, /type must be one of child-question, lead-question, approval, gate, lead-reply, events/],
      [{ type: "events" }, /mode must be ring, silent, asked or off/],
      [{ type: "events", mode: "loud" }, /mode must be ring, silent, asked or off/],
      // TG-10: asked is the lead reply's only.
      [{ type: "events", mode: "asked" }, /asked is for lead-reply only/],
      [{ quiet: "22:00-07:30" }, /quiet must be/],
      [{ quiet: { ...PRAGUE, start: "24:00" } }, /HH:MM/],
      [{ quiet: { ...PRAGUE, end: "7:30" } }, /HH:MM/],
      [{ quiet: { ...PRAGUE, tz: "Europe/Prague; rm -rf" } }, /IANA/],
      [{ quiet: { ...PRAGUE, tz: 1 } }, /IANA/],
    ];
    for (const [body, why] of bad) assert.match(actionProblem({ id: ID, kind: "notify", ...body }) ?? "", why, JSON.stringify(body));
  });
});

describe("MA-12: Pi checks the values", () => {
  it("approval and gate are never off; a real time zone; start and end differ", () => {
    assert.match(notifyChangeProblem({ type: "approval", mode: "off" })!, /approval needs a decision: ring or silent, never off/);
    assert.match(notifyChangeProblem({ type: "gate", mode: "off" })!, /gate needs a decision/);
    assert.equal(notifyChangeProblem({ type: "gate", mode: "silent" }), undefined);
    assert.equal(notifyChangeProblem({ type: "child-question", mode: "off" }), undefined);
    assert.match(notifyChangeProblem({ quiet: { ...PRAGUE, tz: "Mars/Olympus_Mons" } })!, /unknown time zone: Mars\/Olympus_Mons/);
    assert.match(notifyChangeProblem({ quiet: { ...PRAGUE, end: "22:00" } })!, /differ/);
    assert.equal(notifyChangeProblem({ quiet: PRAGUE }), undefined);
    assert.equal(notifyChangeProblem({ quiet: null }), undefined);
  });
});

describe("MA-12: quiet hours", () => {
  // 2026-01-15: Prague is UTC+1 (CET).
  const winter = (hhmm: string) => Date.parse(`2026-01-15T${hhmm}:00Z`);
  it("a window across midnight: 22:00–07:30 local", () => {
    assert.equal(inQuiet(PRAGUE, winter("20:59")), false, "21:59 local");
    assert.equal(inQuiet(PRAGUE, winter("21:00")), true, "22:00 local");
    assert.equal(inQuiet(PRAGUE, winter("23:30")), true, "00:30 local");
    assert.equal(inQuiet(PRAGUE, winter("06:29")), true, "07:29 local");
    assert.equal(inQuiet(PRAGUE, winter("06:30")), false, "07:30 local: the end is not in it");
    assert.equal(inQuiet({ start: "12:00", end: "13:00", tz: "UTC" }, winter("12:30")), true, "a window within a day");
    assert.equal(inQuiet({ start: "12:00", end: "13:00", tz: "UTC" }, winter("13:00")), false);
    assert.equal(inQuiet(null, winter("23:00")), false);
  });

  it("DST: the wall clock, not a fixed offset (Prague's spring and autumn changes)", () => {
    // 2026-03-29 01:00Z Prague goes to UTC+2: 05:20Z is 07:20 (quiet), 05:35Z is 07:35 (not; UTC+1 would say 06:35).
    assert.equal(inQuiet(PRAGUE, Date.parse("2026-03-29T05:20:00Z")), true);
    assert.equal(inQuiet(PRAGUE, Date.parse("2026-03-29T05:35:00Z")), false);
    // 2026-10-25 01:00Z back to UTC+1: 06:20Z is 07:20 (quiet; UTC+2 would say 08:20).
    assert.equal(inQuiet(PRAGUE, Date.parse("2026-10-25T06:20:00Z")), true);
    // The evening before the spring change: 20:30Z is 21:30 CET, 21:00Z 22:00.
    assert.equal(inQuiet(PRAGUE, Date.parse("2026-03-28T20:30:00Z")), false);
    assert.equal(inQuiet(PRAGUE, Date.parse("2026-03-28T21:00:00Z")), true);
    // Summer: 20:00Z is 22:00 CEST.
    assert.equal(inQuiet(PRAGUE, Date.parse("2026-07-01T20:00:00Z")), true);
    assert.equal(inQuiet(PRAGUE, Date.parse("2026-07-01T19:59:00Z")), false);
  });

  it("a ring is silent inside; silent and off stay; an invalid tz is never quiet", () => {
    const settings: NotifySettings = { ...DEFAULT_NOTIFY, kinds: { ...DEFAULT_NOTIFY.kinds, "child-question": "off" }, quiet: PRAGUE };
    assert.equal(effectiveMode(settings, "approval", winter("23:00")), "silent");
    assert.equal(effectiveMode(settings, "approval", winter("12:00")), "ring");
    assert.equal(effectiveMode(settings, "events", winter("23:00")), "off", "TG-10: events are off by default");
    assert.equal(effectiveMode({ ...settings, kinds: { ...settings.kinds, events: "ring" } }, "events", winter("23:00")), "silent");
    assert.equal(effectiveMode(settings, "child-question", winter("23:00")), "off");
    assert.equal(inQuiet({ ...PRAGUE, tz: "Nowhere/Land" }, winter("23:00")), false);
  });
});

describe("MA-12: stored on Pi, applied, in the snapshot, audited", () => {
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
    const ctx: any = { ...pi.lead.ctx, sessionManager: { ...pi.lead.ctx.sessionManager, getSessionId: () => "s-1" }, hasUI: true, ui: { ...pi.lead.ctx.ui, notify: (text: string) => void notes.push(text), confirm: async () => true, setWidget() {}, setStatus() {} } };
    const remote = index.__test__.telegramRemote()!(ctx);
    const snap = () => index.__test__.miniAppSnapshot()!(ctx);
    const flock = pi.registeredCommands.find((command: any) => command.name === "flock");
    return { pi, index, remote, snap, entries, notes, ctx, flock };
  }

  it("defaults; a change is saved as `flock-notify` {v:2, kinds, quiet}, read back from the branch; off refused for a decision", async () => {
    const { pi, index, remote, snap, entries, notes } = await lead();
    assert.deepEqual(snap().notify, DEFAULT_NOTIFY);
    assert.deepEqual(remote.notify!({ type: "events", mode: "silent" }), { status: "done", message: "✓ events silent" });
    assert.deepEqual(remote.notify!({ type: "events", mode: "silent" }), { status: "already", message: "events is already silent" });
    assert.deepEqual(remote.notify!({ quiet: PRAGUE }), { status: "done", message: "✓ quiet hours 22:00–07:30 Europe/Prague" });
    const refused = remote.notify!({ type: "approval", mode: "off" });
    assert.deepEqual(refused, { status: "rejected", message: "approval needs a decision: ring or silent, never off" });
    assert.equal(remote.notify!({ quiet: { ...PRAGUE, tz: "Mars/Base" } }).status, "rejected");
    const saved = entries.filter(([type]) => type === "flock-notify").map(([, data]) => data);
    assert.equal(saved.length, 2);
    assert.deepEqual(saved.at(-1), { v: 2, session: "s-1", kinds: { ...DEFAULT_NOTIFY.kinds, events: "silent" }, quiet: PRAGUE });
    assert.deepEqual(snap().notify, { kinds: { ...DEFAULT_NOTIFY.kinds, events: "silent" }, quiet: PRAGUE });
    assert.ok(notes.some((note) => /from the Mini App: notify events=silent/.test(note)), "the TUI hears of it");
    // The round trip: what a resume reads from the branch.
    const branch = entries.map(([customType, data]) => ({ type: "custom", customType, data }));
    assert.deepEqual(index.savedNotify(branch, "s-1"), { kinds: { ...DEFAULT_NOTIFY.kinds, events: "silent" }, quiet: PRAGUE });
    assert.deepEqual(index.savedNotify([], "s-1"), DEFAULT_NOTIFY);
    // A hand-edited entry can't turn a decision off.
    assert.equal(parseNotify({ v: 2, kinds: { approval: "off", gate: "loud", events: "ring" }, quiet: { start: "x" } })!.kinds.approval, "ring");
    assert.deepEqual(parseNotify({ v: 2, kinds: { events: "ring" }, quiet: null }), { kinds: { ...DEFAULT_NOTIFY.kinds, events: "ring" }, quiet: null });
    remote.notify!({ quiet: null });
    assert.equal(snap().notify!.quiet, null);
    pi.fire("session_shutdown", { reason: "reload" });
  });

  it("/fl telegram notify shows the values", async () => {
    const { pi, remote, notes, flock, ctx } = await lead();
    remote.notify!({ type: "gate", mode: "silent" });
    remote.notify!({ quiet: PRAGUE });
    await flock.handler("telegram notify", ctx);
    const said = notes.at(-1)!;
    assert.match(said, /child-question\s+ring/);
    assert.match(said, /gate\s+silent/);
    assert.match(said, /events\s+off/);
    assert.match(said, /lead-reply\s+asked/);
    assert.match(said, /quiet hours 22:00–07:30 Europe\/Prague/);
    pi.fire("session_shutdown", { reason: "reload" });
  });

  it("runAction: audited as a setting, target `notify <type>=<mode>` / `notify quiet=…`; a bad value never reaches Pi's handler", async () => {
    const audits: AuditInput[] = [];
    const calls: unknown[] = [];
    const remote: RemoteActions = {
      steer: () => {}, order: () => undefined, answer: () => "unknown", stop: () => ({ status: "done", message: "" }),
      status: () => "", children: () => "", goal: () => "", detail: () => undefined, diff: async () => ({ error: "" }),
      audit: (entry) => void audits.push(entry),
      notify: (change) => (calls.push(change), { status: "done", message: "✓" }),
    };
    const host: ActionHost = { remote, pairedUserId: () => USER, live: () => true, choices: () => undefined, settled: () => undefined };
    assert.equal((await runAction(action({ kind: "notify", type: "events", mode: "off" }), host)).status, "done");
    assert.equal((await runAction(action({ kind: "notify", quiet: PRAGUE }), host)).status, "done");
    assert.equal((await runAction(action({ kind: "notify", quiet: null }), host)).status, "done");
    assert.equal((await runAction(action({ kind: "notify", type: "gate", mode: "off" }), host)).status, "rejected");
    assert.deepEqual(audits.map((entry) => [entry.action, entry.target, entry.result]), [
      ["setting", "notify events=off", "done"],
      ["setting", "notify quiet=22:00-07:30 Europe/Prague", "done"],
      ["setting", "notify quiet=off", "done"],
      ["setting", "notify gate=off", "rejected"],
    ]);
    assert.equal(calls.length, 3);
  });
});

describe("MA-12: the publisher applies them at each send", () => {
  function publisher(modes: Partial<Record<NotifyKind, NotifyMode>>, gapMs = 0) {
    const dir = mkdtempSync(join(tmpdir(), "flock-ma12-"));
    const calls: Array<{ method: string; params: any }> = [];
    let id = 100;
    const current: Partial<Record<NotifyKind, NotifyMode>> = { ...modes };
    const pub = new Publisher({
      client: { call: async (method: string, params: any) => (calls.push({ method, params }), { message_id: ++id }) } as any,
      dir, chatId: 42, thread: () => 7, sessionId: "lead-1", gapMs, onError: (what, error) => { throw new Error(`${what}: ${error}`); }, onOk: () => {},
      mode: (kind) => current[kind] ?? DEFAULT_NOTIFY.kinds[kind],
    });
    const sends = () => calls.filter((call) => call.method === "sendMessage" || call.method === "sendDocument");
    return { pub, calls, sends, current, done: () => rmSync(dir, { recursive: true, force: true }) };
  }
  const question = { ref: "api/q-1", child: "api", question: "Which DB?", options: ["pg", "sqlite"], freeText: true };

  it("ring: disable_notification false; silent: true; off: nothing sent", async () => {
    const { pub, sends, done } = publisher({ "child-question": "silent", "lead-question": "off", approval: "silent", gate: "ring", "lead-reply": "off", events: "ring" });
    pub.questions([question], () => "✓");
    pub.lead("lead/t1", { question: "Ship it?", options: ["yes"] });
    pub.ask("approval", "launch-1", "Launch db?");
    pub.ask("gate", "review-1", "Review api?");
    pub.reply("All done.");
    pub.event("🦆 api reported", "api", { ts: 1, details: false });
    await pub.flush(2_000);
    const got = sends().map((call) => [call.params.text.split(":")[0].slice(0, 12), call.params.disable_notification]);
    assert.deepEqual(got, [["❓ api", true], ["Launch db?", true], ["Review api?", false], ["🦆 api repor", false]]);
    done();
  });

  it("defaults (TG-10): questions and decisions ring; a reply only when asked; events not sent", async () => {
    const { pub, sends, done } = publisher({});
    pub.questions([question], () => "✓");
    pub.ask("gate", "review-1", "Review api?");
    pub.reply("All done.");
    pub.reply("Asked for.", true);
    pub.event("🦆 api reported");
    await pub.flush(2_000);
    assert.deepEqual(sends().map((call) => [call.params.text.slice(0, 10), call.params.disable_notification]), [["❓ api: Whi", false], ["Review api", false], ["Asked for.", false]]);
    done();
  });

  it("off later: messages already sent are still settled (their edits go); new ones of that kind don't", async () => {
    const { pub, calls, sends, current, done } = publisher({});
    pub.questions([question], () => "✓");
    pub.lead("lead/t1", { question: "Ship it?", options: ["yes"] });
    await pub.flush(2_000);
    assert.equal(sends().length, 2);
    current["child-question"] = "off";
    current["lead-question"] = "off";
    pub.questions([{ ...question, ref: "api/q-2", question: "And the cache?" }], (ref) => `✓ answered ${ref}`);
    pub.done("lead/t1", "✓ yes");
    await pub.flush(2_000);
    await until(() => calls.filter((call) => call.method === "editMessageText").length === 2);
    const edits = calls.filter((call) => call.method === "editMessageText").map((call) => call.params.text);
    assert.ok(edits.some((text) => /Which DB\?[\s\S]*✓ answered api\/q-1/.test(text)), "the sent question settled (no longer open)");
    assert.ok(edits.some((text) => /Ship it\?[\s\S]*✓ yes/.test(text)), "the sent lead question settled");
    assert.equal(sends().length, 2, "the new question, off, never went");
    done();
  });

  it("a mode is read when it is sent: queued under ring, sent silent after a change", async () => {
    const { pub, sends, current, done } = publisher({ events: "silent", "lead-reply": "ring" }, 50);
    pub.event("🦆 first");
    pub.reply("one");
    current["lead-reply"] = "silent";
    await pub.flush(2_000);
    assert.deepEqual(sends().map((call) => [call.params.text, call.params.disable_notification]), [["🦆 first", true], ["one", true]]);
    done();
  });
});

describe("MA-12: the app's view-model", () => {
  const withNotify = (notify?: NotifySettings, over: Record<string, unknown> = {}) => ({ ...fixtureSnapshot("s1"), ...(notify ? { notify } : {}), ...over }) as any;

  it("a row per kind with ring/silent/off (and asked for the lead's reply); off disabled for approval and gate (why); unknown on an older Pi", () => {
    const view = notifyView(withNotify({ ...DEFAULT_NOTIFY, kinds: { ...DEFAULT_NOTIFY.kinds, events: "off" } }))!;
    assert.deepEqual(view.rows.map((row) => [row.type, row.mode]), [
      ["child-question", "ring"], ["lead-question", "ring"], ["approval", "ring"], ["gate", "ring"], ["lead-reply", "asked"], ["events", "off"], ["budget", "ring"],
    ]);
    const approval = view.rows.find((row) => row.type === "approval")!;
    assert.deepEqual(approval.options.map((option) => [option.mode, option.disabled]), [["ring", undefined], ["silent", undefined], ["off", "needs a decision: ring or silent"]]);
    assert.deepEqual(view.rows.find((row) => row.type === "events")!.options.map((option) => option.disabled), [undefined, undefined, undefined]);
    assert.equal(view.quiet, null);
    assert.equal(notifyView(withNotify()), undefined, "an older Pi says nothing: no card");
    assert.match(notifyView(withNotify(DEFAULT_NOTIFY, { accepting: false }))!.disabled!, /Publishing is off/);
  });

  it("a confirm only when turning something off", () => {
    assert.match(notifyConfirmText({ type: "events", mode: "off" }, "ABC-1 · api")!, /^Stop sending flock events to Telegram for ABC-1 · api\?/);
    assert.match(notifyConfirmText({ type: "child-question", mode: "off" }, "x")!, /The app still shows them/);
    assert.equal(notifyConfirmText({ type: "events", mode: "ring" }, "x"), undefined);
    assert.equal(notifyConfirmText({ type: "gate", mode: "silent" }, "x"), undefined);
    assert.equal(notifyConfirmText({ quiet: PRAGUE }, "x"), undefined);
    assert.equal(notifyConfirmText({ quiet: null }, "x"), undefined);
    assert.ok(notifyConfirmText({ type: "events", mode: "off" }, "s".repeat(400))!.length <= 256);
  });

  it("quiet hours: as set, else 22:00–07:30 in the device's zone", () => {
    assert.deepEqual(quietDraft(null, "America/New_York"), { start: "22:00", end: "07:30", tz: "America/New_York" });
    assert.deepEqual(quietDraft(PRAGUE, "America/New_York"), PRAGUE);
    assert.deepEqual(quietDraft(null, undefined), { start: "22:00", end: "07:30", tz: "UTC" });
  });

  it("Retry asks the off confirm again; other notify changes go without one", async () => {
    const asked: string[] = [];
    const deps = { confirm: async (text: string) => (asked.push(text), true), guard: async () => { throw new Error("no guard for notify"); } };
    assert.equal(await retryCheck({ kind: "notify" }, { said: "events off", guard: { confirm: "Stop sending flock events?", reason: "events off" } }, deps), true);
    assert.equal(await retryCheck({ kind: "notify" }, { said: "events ring" }, deps), true);
    assert.deepEqual(asked, ["Try again? Stop sending flock events?"]);
  });
});
