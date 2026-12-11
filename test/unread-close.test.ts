// UC-1: closing a child marks it seen up to its close event, whatever closed it, so `• N unread` counts only what is new
// to the user. Anything recorded for the child after its close (a late report, a reopen) is unread again as usual.
import { child, fixture, lead, registryDir, repo, report } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { closeNote, deliverPendingReport, noteUserMessage, reconcileEndedChildren, sendFinal, userClosedNote } from "../pi-extension/subagents/orders.ts";
import { queueReport } from "../pi-extension/subagents/reports.ts";
import { registerName } from "../pi-extension/subagents/session.ts";
import { completionMessage } from "../pi-extension/subagents/watch.ts";
import { panelHeader } from "../pi-extension/subagents/panel.ts";
import { flockEvents, hasUnread, lastSeen, loadEvents, recordEvent, unreadChildren, type FlockEvent } from "../pi-extension/subagents/events.ts";

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
/** Events of one millisecond tie: a step after a close waits for the next one. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 2));
const result = (name: string, extra: Record<string, unknown> = {}) => ({ name, task: "", summary: "", exitCode: 0, elapsed: 3, ...extra });

function logged() {
  const pi = lead();
  pi.api.appendEntry = (customType: string, data: unknown) => pi.lead.entries.push({ type: "custom", customType, data });
  /** /reload: the index rebuilt from what the session saved. */
  const reload = () => loadEvents(pi.lead.entries.filter((entry: any) => entry.type === "custom"));
  return { ...pi, reload };
}
/** The child's last event of these kinds. */
const last = (name: string, kinds: FlockEvent["kind"][]) => flockEvents().filter((event) => event.child === name && kinds.includes(event.kind)).at(-1);
/** A report the user never opened, before the close. */
const unseenReport = (name: string) => recordEvent({ ts: Date.now() - 1000, kind: "report", level: "info", child: name, text: `${name} ✓ reported done` });

beforeEach(() => loadEvents([]));

describe("UC-1: a close marks the child seen", () => {
  it("every close path: by you, autoclose, its own exit, a crash, an auto-exit child's result, open work, a reviewer's verdict", () => {
    logged();
    const closes: Array<[string, (name: string) => void, FlockEvent["kind"]]> = [
      ["web", (name) => { const web = child(name, fixture.root); web.orders.clear(); sendFinal(web.sessionFile, closeNote(web, userClosedNote(web, result(name))!)); }, "close"],
      ["auto", (name) => { const auto = child(name, fixture.root, undefined, { autoClosed: true }); auto.orders.clear(); sendFinal(auto.sessionFile, completionMessage(auto, result(name))); }, "close"],
      ["own", (name) => { const own = child(name, fixture.root); own.orders.clear(); sendFinal(own.sessionFile, completionMessage(own, result(name))); }, "close"],
      ["db", (name) => { const db = child(name, fixture.root); db.orders.clear(); sendFinal(db.sessionFile, completionMessage(db, result(name, { exitCode: 1, errorMessage: "boom" }))); }, "error"],
      ["task", (name) => { const task = child(name, fixture.root, undefined, { persistent: false, task: "Goal: x" }); sendFinal(task.sessionFile, completionMessage(task, result(name, { summary: "done it" }))); }, "result"],
      ["api", (name) => { const api = child(name, fixture.root); sendFinal(api.sessionFile, closeNote(api, userClosedNote(api, result(name))!)); }, "undelivered"],
    ];
    for (const [name, close, kind] of closes) {
      unseenReport(name);
      assert.ok(hasUnread(name), `${name}: unread before its close`);
      close(name);
      const event = last(name, [kind]);
      assert.ok(event, `${name}: its ${kind} event`);
      assert.deepEqual([hasUnread(name), lastSeen(name)], [false, event.ts], `${name}: seen up to its close`);
    }
    assert.deepEqual(unreadChildren(), []);
  });

  it("a reviewer's verdict closes the reviewer: it is seen, its subject's review stays unread", () => {
    logged();
    const reviewer = child("review-api", fixture.root);
    reviewer.orders.clear();
    sendFinal(reviewer.sessionFile, { message: { customType: "subagent_review", content: "Review rv-2 of api wo-1 @abc1234: BLOCK · 1 P0 · 0 P1", display: true, details: { name: "review-api", review: { id: "rv-2", child: "api", verdict: "BLOCK", p0: 1, p1: 0, phase: "block" } } }, options: { triggerTurn: true, deliverAs: "steer" } });
    assert.equal(lastSeen("review-api"), last("api", ["review"])!.ts);
    assert.deepEqual(unreadChildren(), ["api"]);
  });

  it("ended while the lead was away, reconciled at start: its reports and close note land seen", () => {
    logged();
    const { cwd, sha } = repo();
    const api = child("api", cwd);
    registerName(registryDir(), "api", { sessionFile: api.sessionFile, sessionId: null, lastOrder: 1, tmuxSocket: "/tmp/flock-test.sock" });
    queueReport(api.sessionFile, report(sha, "partial"));
    // wo-2 accepted, never reported: the close note lists it.
    queueReport(api.sessionFile, { v: 2, re: "wo-2", state: "accepted" } as any);
    reconcileEndedChildren(registryDir(), "lead", () => [], new Set());
    const close = last("api", ["close", "undelivered"]);
    assert.ok(close, "its close note");
    assert.ok(last("api", ["report"]), "its report");
    assert.deepEqual([hasUnread("api"), lastSeen("api")], [false, close.ts]);
  });
});

describe("UC-1: after the close", () => {
  it("a late report is unread again; a reopen follows the live rules; closing again marks it seen", async () => {
    const pi = logged();
    const { cwd, sha } = repo();
    const api = child("api", cwd);
    sendFinal(api.sessionFile, closeNote(api, userClosedNote(api, result("api"))!));
    assert.equal(hasUnread("api"), false);
    await tick();
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    assert.match(last("api", ["report"])!.text, /late report/);
    assert.equal(hasUnread("api"), true, "the late report is new");
    // The user reopens it: their own send is nothing new.
    await tick();
    noteUserMessage({ name: "api", kind: "order", id: "wo-2", text: "Goal: more", reopened: true });
    assert.equal(hasUnread("api"), false);
    // Live again: its report is unread until opened.
    await tick();
    recordEvent({ kind: "report", level: "info", child: "api", re: "wo-2", text: "api ✓ reported done on order 2" });
    assert.equal(hasUnread("api"), true);
    // Closed again: seen.
    await tick();
    api.orders.clear();
    sendFinal(api.sessionFile, closeNote(api, userClosedNote(api, result("api"))!));
    assert.equal(hasUnread("api"), false);
    assert.ok(pi.lead.entries.some((entry: any) => entry.customType === "flock_seen" && entry.data.child === "api"));
  });

  it("`• N unread` leaves out closed children marked seen; survives /reload; an old session's closes are not backfilled", () => {
    const pi = logged();
    const panel = { flockOn: true, autoSpawn: false, reviewMode: "ask" } as any;
    const header = () => strip(panelHeader([], 120, Date.now(), panel));
    // An old session: a close event with no flock_seen stays unread at load (the user presses M once).
    pi.lead.entries.push({ type: "custom", customType: "flock_event", data: { v: 1, ts: Date.now() - 5000, kind: "close", level: "info", child: "old", text: "old ○ closed by you" } });
    pi.reload();
    assert.deepEqual(unreadChildren(), ["old"]);
    for (const name of ["web", "db"]) {
      unseenReport(name);
      const running = child(name, fixture.root);
      running.orders.clear();
      sendFinal(running.sessionFile, closeNote(running, userClosedNote(running, result(name))!));
    }
    recordEvent({ kind: "report", level: "info", child: "api", text: "api ✓ reported done" });
    assert.deepEqual(unreadChildren().sort(), ["api", "old"]);
    assert.match(header(), /• 2 unread/);
    pi.reload();
    assert.deepEqual(unreadChildren().sort(), ["api", "old"], "web and db stay seen");
    assert.match(header(), /• 2 unread/);
  });
});
