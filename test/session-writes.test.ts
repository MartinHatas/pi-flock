// SC-2: every write flock makes into a lead's Pi session goes to the session the work started in. Pi keeps the extension's
// module for the next session (/new, /fork, /resume), so the shared `live.pi` is another session's by the time late work
// ends: such a write is dropped and logged under NODE_DEBUG=pi-flock, never written to the next session, never thrown.
import { createMockExtensionApi, settle } from "./helpers.ts";
import { child, fixture, repo, report } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { format } from "node:util";
import { afterEach, beforeEach, describe, it } from "node:test";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { askLeadFor, closeNote, deliverPendingReport, sendFinal, userClosedNote } from "../pi-extension/subagents/orders.ts";
import { queueReport } from "../pi-extension/subagents/reports.ts";
import { registerName } from "../pi-extension/subagents/session.ts";
import { dropLog, live, runningSubagents } from "../pi-extension/subagents/state.ts";
import { reviewGate, reviewNow } from "../pi-extension/subagents/review.ts";
import { flockEvents, hasUnread, loadEvents, recordEvent } from "../pi-extension/subagents/events.ts";

const testApi = (subagentsModule as any).__test__;

/** A lead session `id`: flock's extension in a new instance (as Pi makes one per session); what it writes lands in its `entries`. */
function session(id: string) {
  const pi = createMockExtensionApi();
  pi.api.appendEntry = (customType: string, data: unknown) => pi.lead.entries.push({ type: "custom", customType, data });
  Object.assign(pi.lead.ctx.sessionManager, { getSessionId: () => id, getSessionDir: () => fixture.root });
  (subagentsModule as any).default(pi.api);
  pi.startSession();
  return {
    ...pi,
    registryDir: join(fixture.root, "artifacts", id),
    /** Everything written into this session of `type` (entries and messages). */
    of: (type: string) => pi.lead.entries.filter((entry: any) => entry.customType === type),
    shutdown: (reason: string) => Promise.all(pi.fire("session_shutdown", { type: "session_shutdown", reason }, pi.lead.ctx)),
  };
}
type Session = ReturnType<typeof session>;
/** `from` ends (`reason`), then session `id` starts in a new instance of the same module. */
async function switchTo(from: Session, reason: string, id: string) {
  await from.shutdown(reason);
  return session(id);
}
const queued = (sessionFile: string) => readdirSync(`${sessionFile}.reports`).filter((file) => file.endsWith(".json"));

const drops: string[] = [];
const debugWrite = dropLog.write;
beforeEach(() => {
  loadEvents([]);
  drops.length = 0;
  dropLog.write = (text: string, ...args: unknown[]) => void drops.push(format(text, ...args));
});
afterEach(() => {
  dropLog.write = debugWrite;
  // A test that failed before its last shutdown leaves no `live.pi` to the next.
  live.pi = null;
});

describe("SC-2 events: a Telegram input A's poller hands over after the switch", () => {
  const audit = { surface: "telegram" as const, action: "order", target: "api", userId: 1, result: "done" as const };

  it("started in A, finished in B: no flock_event or flock_seen in B, nothing in B's feed, nothing thrown, logged", async () => {
    const a = session("sc2-ev-a");
    const remote = testApi.telegramRemote()(a.lead.ctx);
    const b = await switchTo(a, "new", "sc2-ev-b");
    recordEvent({ kind: "report", level: "info", child: "api", text: "api ✓ reported done" });
    const feed = flockEvents().length;
    remote.audit(audit);
    remote.seen({ child: "api" });
    assert.deepEqual(b.of("flock_event").length, 1, "only B's own event");
    assert.deepEqual(b.of("flock_seen"), []);
    assert.equal(flockEvents().length, feed, "B's feed (and Telegram topic) never hears it");
    assert.equal(hasUnread("api"), true, "B's unread mark stays");
    assert.deepEqual(a.of("flock_event"), [], "A has ended: nothing written there either");
    assert.deepEqual(drops, ["flock_event entry dropped: its session ended", "flock_seen entry dropped: its session ended"]);
    await b.shutdown("quit");
  });

  it("started and finished in A: written once to A", async () => {
    const a = session("sc2-ev-own");
    const remote = testApi.telegramRemote()(a.lead.ctx);
    remote.audit(audit);
    assert.equal(a.of("flock_event").length, 1);
    assert.equal(flockEvents().length, 1);
    assert.deepEqual(drops, []);
    await a.shutdown("quit");
  });
});

describe("SC-2 orders handoff: a child report A's watcher picks up after the switch", () => {
  it("started in A, finished in B: nothing in B, nothing thrown, logged; its report and close note stay on disk", async () => {
    const a = session("sc2-ho-a");
    const { cwd, sha } = repo();
    const api = child("api", cwd, undefined, { writer: a.api });
    queueReport(api.sessionFile, report(sha));
    const b = await switchTo(a, "fork", "sc2-ho-b");
    deliverPendingReport(api); // a late watcher tick of A
    api.orders.clear();
    sendFinal(api.sessionFile, closeNote(api, userClosedNote(api, { name: "api", task: "", summary: "", exitCode: 0, elapsed: 3 })!), a.api);
    await settle();
    assert.deepEqual(b.lead.entries, [], "nothing in B");
    assert.equal(queued(api.sessionFile).length, 2, "the report and the close note stay for A's next scan");
    assert.equal(drops.length, 2);
    for (const line of drops) assert.match(line, /dropped: its session ended$/);
    await b.shutdown("quit");
  });

  it("started and finished in A: written once to A", async () => {
    const a = session("sc2-ho-own");
    const { cwd, sha } = repo();
    const api = child("api", cwd, undefined, { writer: a.api });
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    deliverPendingReport(api); // the next tick: confirmed, not sent again
    assert.equal(a.of("subagent_report").length, 1);
    assert.equal(a.of("flock_event").length, 1);
    assert.equal(queued(api.sessionFile).length, 0, "confirmed: its file goes");
    assert.deepEqual(drops, []);
    await a.shutdown("quit");
  });
});

describe("SC-2 orders steer: `n` asking the lead for a child of A after the switch", () => {
  const waiting = (writer: unknown) => {
    const api = child("api", fixture.root, undefined, { writer });
    api.lastReport = { re: "wo-1", status: "partial", chip: "partial", text: "Status: partial" };
    return api;
  };

  it("started in A, finished in B: no steer, no event in B, nothing thrown, logged", async () => {
    const a = session("sc2-st-a");
    const api = waiting(a.api);
    const b = await switchTo(a, "resume", "sc2-st-b");
    assert.equal(askLeadFor(api, "reported"), false);
    assert.deepEqual(b.lead.entries, []);
    assert.deepEqual(b.sentMessages, []);
    assert.equal(api.askedLead, undefined, "not marked asked");
    assert.deepEqual(drops, ["flock_ask_lead message dropped: its session ended"]);
    await b.shutdown("quit");
  });

  it("started and finished in A: written once to A", async () => {
    const a = session("sc2-st-own");
    const api = waiting(a.api);
    runningSubagents.set("api", api);
    assert.equal(askLeadFor(api, "reported"), true);
    assert.equal(a.of("flock_ask_lead").length, 1);
    assert.deepEqual(a.sentMessages[0].options, { triggerTurn: true, deliverAs: "steer" });
    assert.equal(a.of("flock_event").length, 1);
    assert.deepEqual(drops, []);
    await a.shutdown("quit");
  });
});

describe("SC-2 review: a review started by hand in A whose reviewer launch ends after the switch", () => {
  const start = (a: Session) => {
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base, { lastReport: { re: "wo-1", status: "done", chip: "done", text: `Status: done\nBranch/commit: pi-intent/x@${sha}` } });
    runningSubagents.set("api", api);
    let launched!: () => void;
    reviewGate.launch = (spec) => new Promise((resolve) => (launched = () => resolve({ name: spec.name, model: "m" })));
    const result = reviewNow(api);
    return { result, launched: () => launched() };
  };

  it("started in A, finished in B: no flock_review or event in B, nothing thrown, logged", async () => {
    const a = session("sc2-rv-a");
    const review = start(a);
    const b = await switchTo(a, "new", "sc2-rv-b");
    review.launched();
    assert.equal((await review.result).ok, true);
    assert.deepEqual(b.lead.entries, []);
    assert.deepEqual(a.of("flock_review"), []);
    assert.deepEqual(flockEvents(), []);
    assert.deepEqual(drops, ["flock_review message dropped: its session ended"]);
    await b.shutdown("quit");
  });

  it("started and finished in A: written once to A", async () => {
    const a = session("sc2-rv-own");
    const review = start(a);
    review.launched();
    assert.equal((await review.result).ok, true);
    assert.equal(a.of("flock_review").length, 1);
    assert.equal(a.of("flock_event").length, 1);
    assert.deepEqual(drops, []);
    await a.shutdown("quit");
  });
});

describe("SC-2: a child report dropped after the switch is not lost", () => {
  it("the lead that resumes A delivers it at its start (A2-6 scan), once; B never gets it", async () => {
    const a = session("sc2-resume-a");
    const { cwd, sha } = repo();
    const api = child("api", cwd, undefined, { writer: a.api });
    registerName(a.registryDir, "api", { sessionFile: api.sessionFile, sessionId: null, lastOrder: 1, tmuxSocket: join(fixture.root, "tmux.sock") });
    queueReport(api.sessionFile, report(sha));
    const b = await switchTo(a, "new", "sc2-resume-b");
    deliverPendingReport(api); // A's watcher, late
    assert.equal(queued(api.sessionFile).length, 1);
    // The user resumes A: a new instance whose start scans A's children (the pane is gone: it ended while away).
    const resumed = await switchTo(b, "resume", "sc2-resume-a");
    await settle();
    const reports = resumed.of("subagent_report");
    assert.equal(reports.length, 1);
    assert.match(reports[0].content, /^Sub-agent "api" reports on wo-1/);
    assert.deepEqual(b.lead.entries, []);
    assert.equal(queued(api.sessionFile).length, 0, "confirmed in the resumed session");
    await resumed.shutdown("quit");
  });

  it("a child still running: the next session's watcher of it (its next scan) delivers it, once", async () => {
    const a = session("sc2-scan-a");
    const { cwd, sha } = repo();
    const api = child("api", cwd, undefined, { writer: a.api });
    queueReport(api.sessionFile, report(sha));
    const b = await switchTo(a, "resume", "sc2-scan-b");
    deliverPendingReport(api); // A's watcher, late
    deliverPendingReport({ ...api, writer: b.api }); // B reconnected to the child: its own watcher's tick
    assert.equal(b.of("subagent_report").length, 1);
    assert.equal(queued(api.sessionFile).length, 0);
    await b.shutdown("quit");
  });
});

describe("SC-2: the drop log", () => {
  it("goes to stderr under NODE_DEBUG=pi-flock", () => {
    const state = new URL("../pi-extension/subagents/state.ts", import.meta.url).href;
    const code = `import { appendOwn } from ${JSON.stringify(state)}; appendOwn({ appendEntry() { throw new Error("written"); } }, "flock_event", {});`;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, NODE_DEBUG: "pi-flock" }, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /^PI-FLOCK \d+: flock_event entry dropped: its session ended$/m);
  });
});
