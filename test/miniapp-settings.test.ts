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
