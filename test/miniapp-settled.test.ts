// rv-47 (MA-3): every settlement reaches the snapshot's `settled` (child answers from the TUI, Telegram or the app too,
// recorded before the snapshot goes); a review link opened after its gate settled lands on the delivered report or a
// toast, never on a held report that is gone; and every snapshot text built from free text is redacted with the door's
// own secrets before it is cut (a table over the builder), including text cut upstream.
import "./helpers.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMockExtensionApi } from "./helpers.ts";
import { at, flock, GOAL, NOW, PHASES } from "./quack-fixtures.ts";
import { recordEvent } from "../pi-extension/subagents/events.ts";
import { buildSnapshot, type SnapshotInput } from "../pi-extension/subagents/miniapp-snapshot.ts";
import { leadAnswerText } from "../pi-extension/subagents/telegram-bridge.ts";
import { focusAppUrl, MiniAppPusher } from "../pi-extension/telegram/miniapp.ts";
import { focusFrom, focusOutcome, type NeedsCard } from "../miniapp/web/model.ts";

/** A configured secret no pattern knows (the relay secret, a bot token kept in the Keychain). */
const SECRET = "zqxjkvbw9137mnpl";
const T = 1_797_000_000_000;

describe("rv-47: settled, late links, redaction at every cut", () => {
  it("1: a child's answer (TUI, the lead, Telegram in its pane) is in the snapshot's `settled`, and a late tap says how", async () => {
    const pi = createMockExtensionApi();
    const index = await import("../pi-extension/subagents/index.ts");
    index.default(pi.api);
    pi.startSession();
    recordEvent({ kind: "answer", level: "info", child: "api", re: "q-2", text: "api ← you: answer to question 2", detail: "v2 (the new contract)" });
    recordEvent({ kind: "answer", level: "info", child: "api", re: "q-3", text: "api ← lead: answer to question 3", detail: "SQLite" });
    recordEvent({ kind: "answer", level: "info", child: "web", re: "q-1", text: "web: question 1 answered from Telegram in its pane" });
    const snapshot = index.__test__.miniAppSnapshot()!(pi.lead.ctx as any);
    const settled = new Map((snapshot.settled ?? []).map((item) => [item.ref, item.text]));
    assert.equal(settled.get("api/q-2"), "✓ answered in TUI: v2 (the new contract)");
    assert.equal(settled.get("api/q-3"), "✓ answered by the lead: SQLite");
    assert.equal(settled.get("web/q-1"), "✓ answered in Telegram");
    assert.deepEqual(focusOutcome({ kind: "card", sessionId: snapshot.sessionId, ref: "api/q-2" }, [], snapshot), { toast: "already answered: answered in TUI: v2 (the new contract)", session: snapshot.sessionId });
    pi.fire("session_shutdown", { reason: "reload" });
  });

  it("2: a review link names its commit; opened after the gate settled it goes to the delivered report, else to a toast, never to the held one", () => {
    const sha = "4f2a9c1e88d0b1a2c3d4e5f60718293a4b5c6d7e";
    const url = focusAppUrl("https://flock.example.com", "s1", { ref: "review-4", child: "api", at: T, commit: sha })!;
    assert.equal(url, `https://flock.example.com/?session=s1&focus=review-4&view=report&child=api&eventAt=${T}&commit=${sha}`);
    const focus = focusFrom(url.slice(url.indexOf("?")))!;
    assert.deepEqual(focus, { kind: "card", sessionId: "s1", ref: "review-4", report: { child: "api", at: T, commit: sha } });
    const card = { key: "s1:review-4", sessionId: "s1", action: { ref: "review-4", kind: "gate" } } as unknown as NeedsCard;
    assert.deepEqual(focusOutcome(focus as any, [card], { children: [], settled: [] } as any), { report: { child: "api", at: T } }, "still waiting: its held report");
    const delivered = { children: [{ name: "api", commit: sha, reportAt: T + 60_000 }], settled: [{ ref: "review-4", text: "✓ review chosen in TUI" }] };
    assert.deepEqual(focusOutcome(focus as any, [], delivered as any), { report: { child: "api", at: T + 60_000 }, toast: "already answered: review chosen in TUI" });
    const moved = { children: [{ name: "api", commit: "def5678", reportAt: T + 90_000 }], settled: [{ ref: "review-4", text: "✓ skipped in TUI" }] };
    assert.deepEqual(focusOutcome(focus as any, [], moved as any), { toast: "already answered: skipped in TUI", session: "s1" });
    assert.deepEqual(focusOutcome(focus as any, [], { children: [{ name: "api", commit: sha, reportAt: T }] } as any), { toast: "no longer waiting", session: "s1" }, "its only report is the held one, gone now");
  });

  it("3: a lead answer is kept whole until the snapshot redacts it with the door's secrets, then cut: no part of a secret across the cut", () => {
    const how = leadAnswerText({ details: { status: "answered", typed: `${"word ".repeat(58)}${SECRET}${SECRET}${SECRET}${SECRET}`, via: "telegram" } });
    assert.ok(how.includes(SECRET), "kept whole here");
    const snapshot = buildSnapshot({ sessionId: "s1", title: "t", cwd: "/x", now: T, panel: { flockOn: true, autoSpawn: false }, agents: [], phases: new Map(), events: [], unread: 0, waiting: [], settled: [["lead/t1", how]], secrets: [SECRET] });
    assert.ok(!JSON.stringify(snapshot).includes(SECRET.slice(0, 4)), JSON.stringify(snapshot.settled));
  });

  it("3: the pusher builds the snapshot with the door's own secrets (the relay secret, the bot token)", async () => {
    const got: unknown[] = [];
    const pusher = new MiniAppPusher({
      url: "http://127.0.0.1:9", sessionId: "s1", active: () => true, secret: async () => "relay-secret-value", secrets: () => ["bot-token-value-1"],
      build: (secrets) => (got.push(secrets), undefined), fetch: (async () => new Response(null, { status: 204 })) as any,
    });
    pusher.start();
    for (let i = 0; i < 100 && !got.length; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    pusher.stop();
    assert.deepEqual(got[0], ["relay-secret-value", "bot-token-value-1"]);
  });

  /** Every free-text field of the snapshot: how a value gets in, and the length it is cut at. */
  const FIELDS: Array<[string, number, (input: SnapshotInput, value: string) => void]> = [
    ["title", 128, (input, value) => void (input.title = value)],
    ["cwd", 80, (input, value) => void (input.cwd = `/work/${value}`)],
    ["goal objective", 500, (input, value) => void (input.panel.goal = { ...GOAL, objective: value })],
    ["goal check", 300, (input, value) => void (input.panel.goal = { ...GOAL, criteria: [value], accepted: [false] })],
    ["child question", 300, (input, value) => void (input.agents[0].questions = new Map([["q-1", { question: value, audience: "user", options: ["a"] }]]))],
    ["question choice", 120, (input, value) => void (input.agents[0].questions = new Map([["q-1", { question: "pick", audience: "user", options: [value] }]]))],
    ["waiting item", 300, (input, value) => void (input.waiting = [{ ref: "launch-1", kind: "approval", text: value }])],
    ["waiting choice", 120, (input, value) => void (input.waiting = [{ ref: "lead/t1", kind: "lead", text: "which?", options: [value] }])],
    ["feed line", 300, (input, value) => void (input.events = [{ v: 1, ts: NOW, kind: "note", level: "info", text: value }])],
    ["settled", 300, (input, value) => void (input.settled = [["api/q-1", value]])],
    ["lead recent", 1500, (input, value) => void (input.conversation = [{ at: NOW, role: "lead", text: value }])],
  ];

  it("table: every free-text field is redacted with the door's secrets before its cut, wherever the secret meets the cut", () => {
    for (const [name, max, put] of FIELDS) {
      for (const offset of [max - 12, max - 6, max - 2, max - 1, max]) {
        const input: SnapshotInput = {
          sessionId: "s1", title: "t", cwd: "/x", now: NOW, panel: { flockOn: true, autoSpawn: false }, agents: flock().slice(0, 1), phases: PHASES, events: [], unread: 0, waiting: [],
          busy: false, actions: true, secrets: [SECRET],
        };
        put(input, `${"a".repeat(Math.max(0, offset))}${SECRET}${" tail".repeat(400)}`);
        const sent = JSON.stringify(at(() => buildSnapshot(input)));
        assert.ok(!sent.includes(SECRET.slice(0, 4)), `${name} at ${offset}`);
      }
    }
  });

  it("table: text cut before it reached the builder (a Feed line, a label) loses its last partial word", () => {
    const input: SnapshotInput = {
      sessionId: "s1", title: "t", cwd: "/x", now: NOW, panel: { flockOn: true, autoSpawn: false }, agents: [], phases: new Map(), unread: 0, waiting: [], secrets: [SECRET],
      events: [{ v: 1, ts: NOW, kind: "order", level: "info", child: "api", text: `api ← you: order 2 · use ${SECRET.slice(0, 9)}…` }],
    };
    const feed = buildSnapshot(input).feed[0].text;
    assert.equal(feed, "api ← you: order 2 · use …");
  });
});
