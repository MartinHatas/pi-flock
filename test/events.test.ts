// DX-1: the flock event log (events.ts). Every path that sends the lead a flock message, and every user or lead send,
// records exactly one `flock_event`; the log survives /reload; text is one line of at most 120 characters.
import { until } from "./helpers.ts";
import { child, fixture, lead, repo, report } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { join } from "node:path";
import { askLeadFor, closeNote, deliverPendingQuestion, deliverPendingReport, sendDueReminders, sendFinal, sendUserMessage, userClosedNote } from "../pi-extension/subagents/orders.ts";
import { queueQuestion, queueReport } from "../pi-extension/subagents/reports.ts";
import { live, runningSubagents } from "../pi-extension/subagents/state.ts";
import { reviewGate, reviewNow } from "../pi-extension/subagents/review.ts";
import { chipText, EVENT_TEXT_MAX, eventsStartedAt, flockEvents, loadEvents, messageEvent, recordEvent, toolEvent, type FlockEvent } from "../pi-extension/subagents/events.ts";

/** The lead with flock loaded; appendEntry writes into its session, as Pi's does. */
function logged(opts: Parameters<typeof lead>[0] = {}) {
  const pi = lead(opts);
  pi.api.appendEntry = (customType: string, data: unknown) => pi.lead.entries.push({ type: "custom", customType, data });
  const events = () => pi.lead.entries.filter((entry: any) => entry.customType === "flock_event").map((entry: any) => entry.data as FlockEvent);
  return { ...pi, events };
}
const brief = (event: FlockEvent) => ({ kind: event.kind, level: event.level, child: event.child, re: event.re, text: event.text });
const oneLineChip = (event: FlockEvent) => {
  assert.ok(event.text.length <= EVENT_TEXT_MAX, `≤${EVENT_TEXT_MAX}: ${event.text}`);
  assert.doesNotMatch(event.text, /\n/);
};

beforeEach(() => loadEvents([]));

describe("events from messages to the lead (one per send, when it lands)", () => {
  it("a report: kind, child, order, `api ✓ reported done on order 1 · branch@sha`, the body as detail", async () => {
    const pi = logged();
    const { cwd, sha } = repo();
    const api = child("api", cwd);
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => pi.events().length === 1, "the event");
    const [event] = pi.events();
    assert.deepEqual(brief(event), { kind: "report", level: "info", child: "api", re: "wo-1", text: `api ✓ reported done on order 1 · pi-intent/x@${sha.slice(0, 7)}` });
    assert.match(event.envelope!, /\.json$/, "rv-18 #1: its handoff envelope, to open this report and not the order's latest");
    assert.match(event.detail!, /^Status: done\nChanges: x/);
    oneLineChip(event);
    assert.deepEqual(flockEvents(), pi.events(), "indexed as recorded");
    // Drained again: the report is confirmed already, nothing more.
    deliverPendingReport(api);
    assert.equal(pi.events().length, 1);
  });

  it("questions to the lead and to you; in-pane questions and their answers", () => {
    const pi = logged();
    const api = child("api", fixture.root);
    queueQuestion(api.sessionFile, { v: 2, id: "q-3", re: "wo-1", audience: "user", name: "api", agent: "repo", question: "Ship on\nFriday?" });
    queueQuestion(api.sessionFile, { v: 2, id: "q-4", audience: "orchestrator", name: "api", agent: "repo", question: "Which port?" });
    deliverPendingQuestion(api);
    queueReport(api.sessionFile, { v: 2, re: "wo-1", state: "asked-user", id: "q-5", question: "Delete the cache?", report: "" } as any);
    queueReport(api.sessionFile, { v: 2, re: "wo-1", state: "user-answered", id: "q-5", question: "Delete the cache?", status: "answered", report: "" } as any);
    deliverPendingReport(api);
    assert.deepEqual(pi.events().map(brief), [
      { kind: "question", level: "warn", child: "api", re: "q-3", text: "api ? asks YOU question 3: Ship on Friday?" },
      { kind: "question", level: "info", child: "api", re: "q-4", text: "api ? asks the lead question 4: Which port?" },
      { kind: "question", level: "warn", child: "api", re: "q-5", text: "api ? asks YOU in its pane question 5: Delete the cache?" },
      { kind: "answer", level: "info", child: "api", re: "q-5", text: "api ↳ you answered question 5 in its pane" },
    ]);
    assert.equal(pi.events()[0].detail, "Ship on\nFriday?");
    pi.events().forEach(oneLineChip);
  });

  it("a takeover and an inbox note", () => {
    const pi = logged();
    const api = child("api", fixture.root);
    queueReport(api.sessionFile, { v: 2, re: "wo-1", state: "takeover", report: "User took over during wo-1" });
    queueReport(api.sessionFile, { v: 2, state: "maybe-delivered", ids: ["wo-1"], report: "1 message(s) were taken before a restart" });
    deliverPendingReport(api);
    assert.deepEqual(pi.events().map(brief), [
      { kind: "takeover", level: "warn", child: "api", re: "wo-1", text: "api ✋ User took over during order 1" },
      { kind: "note", level: "warn", child: "api", re: undefined, text: "api ⚠ 1 message(s) were taken before a restart" },
    ]);
  });

  it("closes: by you (subagent_result), with open work (subagent_undelivered), a crash, and a review verdict", () => {
    const pi = logged();
    const web = child("web", fixture.root);
    web.orders.clear(); // nothing open: the plain close note
    sendFinal(web.sessionFile, closeNote(web, userClosedNote(web, { name: "web", task: "", summary: "", exitCode: 0, elapsed: 3 })!));
    const api = child("api", fixture.root); // wo-1 accepted, never reported
    sendFinal(api.sessionFile, closeNote(api, userClosedNote(api, { name: "api", task: "", summary: "", exitCode: 0, elapsed: 3 })!));
    const db = child("db", fixture.root);
    db.orders.clear();
    sendFinal(db.sessionFile, { message: { customType: "subagent_result", content: 'Sub-agent "db" error: pane gone', display: true, details: { name: "db", task: "", error: "pane gone" } }, options: { triggerTurn: true, deliverAs: "steer" } });
    const reviewer = child("review-api", fixture.root);
    reviewer.orders.clear();
    sendFinal(reviewer.sessionFile, { message: { customType: "subagent_review", content: "Review rv-2 of api wo-1 @abc1234: BLOCK · 1 P0 · 0 P1\n\n- P0: cache", display: true, details: { name: "review-api", review: { id: "rv-2", child: "api", verdict: "BLOCK", p0: 1, p1: 0, phase: "block" } } }, options: { triggerTurn: true, deliverAs: "steer" } });
    assert.deepEqual(pi.events().map(brief), [
      { kind: "close", level: "info", child: "web", re: undefined, text: "web ○ closed by you" },
      { kind: "undelivered", level: "warn", child: "api", re: undefined, text: "api ⚠ closed with open work: 1 unreported order(s)" },
      { kind: "error", level: "error", child: "db", re: undefined, text: "db ✗ pane gone" },
      { kind: "review", level: "warn", child: "api", re: "rv-2", text: "api ◆ review rv-2 on order 1 @abc1234: BLOCK · 1 P0 · 0 P1 · model not recorded" },
    ]);
  });

  it("status lines: reminders name their child when they are all about one", () => {
    const pi = logged();
    const api = child("api", fixture.root);
    runningSubagents.set("api", api);
    const config = { questionMs: 10 * 60_000, orderMs: 15 * 60_000 } as any;
    const phases = new Map([[api.surface, "reported"]]);
    sendDueReminders(pi.api, 0, phases, config);
    sendDueReminders(pi.api, 16 * 60_000, phases, config);
    assert.deepEqual(pi.events().map(brief), [
      { kind: "status", level: "warn", child: "api", re: undefined, text: '⏰ Reminder: "api" is idle with order 1 open and no report. Check its pane or send a follow-up.' },
    ]);
  });

  it("`n` asking the lead, and the orders, cancels and infos you send from the dashboard", () => {
    const pi = logged();
    const api = child("api", fixture.root);
    runningSubagents.set("api", api);
    api.lastReport = { re: "wo-1", status: "partial", chip: "partial", text: "Status: partial" };
    assert.equal(askLeadFor(api, "reported"), true);
    sendUserMessage({ name: "api", kind: "order", message: "Goal: add the feed\n\nScope: dashboard" });
    sendUserMessage({ name: "api", kind: "cancel", message: "", re: "wo-1" });
    sendUserMessage({ name: "api", kind: "info", message: "heads up: main moved" });
    const events = pi.events().map(brief);
    assert.equal(events.length, 4);
    assert.deepEqual(events[0], { kind: "note", level: "info", child: "api", re: "wo-1", text: "api ✋ you asked the lead for its next step on order 1" });
    assert.match(events[1].re!, /^wo-\d+$/);
    assert.deepEqual(events.slice(1), [
      { kind: "order", level: "info", child: "api", re: events[1].re, text: `api ← you: ${events[1].re!.replace("wo-", "order ")} · Goal: add the feed` },
      { kind: "order", level: "info", child: "api", re: "wo-1", text: "api ← you: cancel order 1" },
      { kind: "info", level: "info", child: "api", re: undefined, text: "api ← you: info · heads up: main moved" },
    ]);
    assert.equal(pi.events()[1].detail, "Goal: add the feed\n\nScope: dashboard");
  });

  it("you start a review by hand (flock_review)", async () => {
    const pi = logged();
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base, { lastReport: { re: "wo-1", status: "done", chip: "done", text: `Status: done\nBranch/commit: pi-intent/x@${sha}` } });
    runningSubagents.set("api", api);
    const { ok } = await reviewNow(api);
    assert.ok(ok);
    assert.deepEqual(pi.events().map(brief), [{ kind: "review", level: "info", child: "api", re: "rv-1", text: `api ◆ you started review rv-1 on order 1 @${sha.slice(0, 7)} (review-api)` }]);
  });

  it("the review gate's decision on a held report (gate)", async () => {
    const pi = logged({ ui: true });
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    reviewGate.mode = "ask";
    pi.keys.push("s"); // skip
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => pi.events().length === 2, "the gate and the report");
    assert.deepEqual(pi.events().map(brief).map(({ kind, text }) => [kind, text]), [
      ["gate", `api ◇ you skipped the review @${sha.slice(0, 7)}`],
      ["report", `api ✓ reported done on order 1 · pi-intent/x@${sha.slice(0, 7)}`],
    ]);
  });
});

describe("the lead's own sends (tools)", () => {
  it("subagent_message: an order, an answer; a failed send is an error event", async () => {
    const pi = logged();
    const api = child("api", fixture.root);
    runningSubagents.set("api", api);
    const tool = pi.registeredTools.find((item: any) => item.name === "subagent_message");
    await tool.execute("t1", { name: "api", message: "Goal: fix login" }, undefined, undefined, pi.lead.ctx);
    await tool.execute("t2", { name: "api", kind: "answer", re: "q-2", message: "port 8080" }, undefined, undefined, pi.lead.ctx);
    await tool.execute("t3", { name: "api", kind: "cancel", message: "" }, undefined, undefined, pi.lead.ctx);
    const events = pi.events().map(brief);
    assert.match(events[0].text, /^api ← lead: order \d+ · Goal: fix login$/);
    assert.deepEqual(events.slice(1), [
      { kind: "answer", level: "info", child: "api", re: "q-2", text: "api ← lead: answer to question 2 · port 8080" },
      { kind: "error", level: "warn", child: "api", re: undefined, text: events[2].text },
    ]);
    assert.match(events[2].text, /^api ✗ subagent_message failed: /);
    oneLineChip(pi.events()[2]);
  });

  it("toolEvent: a spawn, a reopen, the lead's review decisions; a declined launch and a refusal are none", () => {
    assert.deepEqual(toolEvent("subagent", { name: "api", task: "Goal: x\nmore" }, { name: "api", status: "started", messageId: "wo-1" }), { kind: "order", level: "info", child: "api", re: "wo-1", text: "api ← lead: spawned with order 1 · Goal: x", detail: "Goal: x\nmore" });
    assert.equal(toolEvent("subagent_message", { name: "api", message: "Goal: y" }, { name: "api", status: "started", messageId: "wo-4" })?.text, "api ← lead: reopened with order 4 · Goal: y");
    assert.equal(toolEvent("subagent", { name: "api", task: "x" }, { error: "approval required" }), undefined);
    // rv-18 #3: an answer to a closed child reopens it with a new order: an order event, not an answer.
    assert.deepEqual(toolEvent("subagent_message", { name: "api", kind: "answer", re: "q-2", message: "port 8080" }, { name: "api", status: "started", messageId: "wo-5" }), { kind: "order", level: "info", child: "api", re: "wo-5", text: "api ← lead: reopened with order 5 · port 8080", detail: "port 8080" });
    assert.deepEqual(messageEvent({ customType: "flock_user_message", content: "x", details: { name: "api", kind: "answer", id: "wo-6", re: "q-2", reopened: true, text: "yes" } })!.kind, "order");
    assert.deepEqual(toolEvent("subagent_review", { name: "api" }, { name: "api", id: "rv-3", sha: "abcdef12345" }), { kind: "gate", level: "info", child: "api", re: "rv-3", text: "api ◇ lead started review rv-3 @abcdef1" });
    assert.equal(toolEvent("subagent_review", { name: "api", skip: true }, { name: "api", skipped: true, reason: "docs only" })?.text, "api ◇ lead skipped the review: docs only");
    assert.equal(toolEvent("subagent_review", { name: "api" }, { name: "api", error: "nothing waits" }), undefined);
  });
});

describe("the log itself", () => {
  it("text: one line, at most 120 characters, control sequences gone", () => {
    const text = chipText(`api ✓ ${"x".repeat(200)}\n\x1b[31mred`);
    assert.equal(text.length, EVENT_TEXT_MAX);
    assert.ok(text.endsWith("…"));
    assert.equal(chipText("a\n\x1b[31mb\tc"), "a b c");
    const report = messageEvent({ customType: "subagent_report", content: `Sub-agent "api" reports on wo-3:\n\n${"y".repeat(500)}`, details: { name: "api", re: "wo-3", fields: { status: "partial" } } })!;
    assert.equal(report.text, "api ◐ reported partial on order 3");
    assert.equal(report.detail!.length, 500);
  });

  it("every flock message type maps to its kind; orchestrator_info is the child's and maps to none", () => {
    const kinds = Object.fromEntries([
      ["subagent_report", { name: "a", re: "wo-1" }], ["subagent_result", { name: "a", closed: true }], ["subagent_review", { name: "r", review: { id: "rv-1", child: "a" } }],
      ["flock_review", { child: "a", id: "rv-1" }], ["subagent_question", { name: "a", id: "q-1" }], ["subagent_user_question", { name: "a", id: "q-1", state: "asked-user" }],
      ["subagent_status", { lines: ["a stalled"] }], ["subagent_undelivered", { name: "a" }], ["subagent_takeover", { name: "a", re: "wo-1" }],
      ["subagent_inbox_note", { name: "a" }], ["flock_user_message", { name: "a", kind: "order", id: "wo-2" }], ["flock_ask_lead", { name: "a" }], ["orchestrator_info", {}],
    ].map(([customType, details]) => [customType, messageEvent({ customType: customType as string, content: "x", details })?.kind ?? "none"]));
    assert.deepEqual(kinds, {
      subagent_report: "report", subagent_result: "close", subagent_review: "review", flock_review: "review", subagent_question: "question", subagent_user_question: "question",
      subagent_status: "status", subagent_undelivered: "undelivered", subagent_takeover: "takeover", subagent_inbox_note: "note", flock_user_message: "order", flock_ask_lead: "note", orchestrator_info: "none",
    });
  });

  it("survives /reload: session_start rebuilds the same events from the branch; a message already in the session at reload records nothing again", async () => {
    const pi = logged();
    const { cwd, sha } = repo();
    const api = child("api", cwd);
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    recordEvent({ kind: "info", level: "info", child: "api", text: "api ← lead: info · x" });
    await until(() => pi.events().length === 2, "two events");
    const before = [...flockEvents()];
    // /reload: a fresh index, then session_start reads the branch.
    loadEvents([]);
    assert.deepEqual(flockEvents(), []);
    pi.fire("session_start", { type: "session_start", reason: "reload" }, pi.lead.ctx);
    assert.deepEqual(flockEvents(), before);
    // A report the earlier session sent and the lead has, whose file is still queued: confirmed without a second event.
    queueReport(api.sessionFile, report(sha, "partial", "wo-2"));
    const file = (await import("../pi-extension/subagents/reports.ts")).queuedFiles(`${api.sessionFile}.reports`)[0];
    pi.lead.entries.push({ type: "custom_message", customType: "subagent_report", details: { name: "api", re: "wo-2", envelope: file.split("/").at(-1) } });
    deliverPendingReport(api);
    assert.equal(pi.events().length, 2, "no second event for it");
  });

  it("no backfill: a branch with flock messages from before the log starts it at load, once (`flock_events_since`); a new one has no note", () => {
    const entries: any[] = [{ type: "custom_message", customType: "subagent_report", details: { name: "api" } }];
    live.pi = { appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }) } as any;
    loadEvents([...entries]);
    const since = eventsStartedAt();
    assert.equal(typeof since, "number");
    assert.deepEqual([flockEvents(), entries.at(-1)], [[], { type: "custom", customType: "flock_events_since", data: { v: 1, since } }]);
    recordEvent({ ts: since! + 1, kind: "note", level: "info", child: "api", text: "api ✋ x" });
    loadEvents([...entries]);
    assert.deepEqual([eventsStartedAt(), flockEvents().length, entries.filter((entry) => entry.customType === "flock_events_since").length], [since, 1, 1]);
    // A new session: its first flock message comes with its event.
    loadEvents([{ type: "custom_message", customType: "subagent_report", details: { name: "api" } }, { type: "custom", customType: "flock_event", data: { v: 1, ts: 1, kind: "report", level: "info", child: "api", text: "api ✓" } }]);
    assert.equal(eventsStartedAt(), undefined);
  });

  it("a child records nothing", () => {
    const saved = process.env.PI_SUBAGENT_SESSION;
    process.env.PI_SUBAGENT_SESSION = join(fixture.root, "child.jsonl");
    const entries: unknown[] = [];
    live.pi = { appendEntry: (...args: unknown[]) => entries.push(args) } as any;
    try {
      recordEvent({ kind: "note", level: "info", text: "x" });
      assert.deepEqual([entries, flockEvents()], [[], []]);
    } finally {
      if (saved === undefined) delete process.env.PI_SUBAGENT_SESSION;
      else process.env.PI_SUBAGENT_SESSION = saved;
    }
  });
});
