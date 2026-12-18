// SC-2: every write flock makes into a lead's Pi session goes to the session the work started in. Pi keeps the extension's
// module for the next session (/new, /fork, /resume), so the shared `live.pi` is another session's by the time late work
// ends: such a write is dropped and logged under NODE_DEBUG=pi-flock, never written to the next session, never thrown.
import { createMockExtensionApi, queuedInbox, setEnv, settle, until } from "./helpers.ts";
import { child, fixture, repo, report } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { format } from "node:util";
import { afterEach, beforeEach, describe, it } from "node:test";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { askLeadFor, closeNote, deliverPendingReport, sendFinal, userClosedNote } from "../pi-extension/subagents/orders.ts";
import { queueReport } from "../pi-extension/subagents/reports.ts";
import { registerName, writeSubagentLoadout } from "../pi-extension/subagents/session.ts";
import { dropLog, live, runningSubagents, STATUS_INTERVAL_KEY } from "../pi-extension/subagents/state.ts";
import { queueInboxMessage } from "../pi-extension/subagents/child-inbox.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { resumeSubagent } from "../pi-extension/subagents/launch.ts";
import { onChildClosed, reportWhenDone, startStatusRefresh, stopStatusRefresh } from "../pi-extension/subagents/watch.ts";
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

  it("started in A, finished in B: no flock_event or flock_seen in B, nothing in B's feed, the audit throws nothing, logged", async () => {
    const a = session("sc2-ev-a");
    const remote = testApi.telegramRemote()(a.lead.ctx);
    const b = await switchTo(a, "new", "sc2-ev-b");
    recordEvent({ kind: "report", level: "info", child: "api", text: "api ✓ reported done" });
    const feed = flockEvents().length;
    remote.audit(audit);
    // rv-70: an action is refused at its entry, as an error the consumer audits (its audit, above, drops quietly).
    assert.throws(() => remote.seen({ child: "api" }), /^Error: its lead session ended$/);
    assert.deepEqual(b.of("flock_event").length, 1, "only B's own event");
    assert.deepEqual(b.of("flock_seen"), []);
    assert.equal(flockEvents().length, feed, "B's feed (and Telegram topic) never hears it");
    assert.equal(hasUnread("api"), true, "B's unread mark stays");
    assert.deepEqual(a.of("flock_event"), [], "A has ended: nothing written there either");
    assert.deepEqual(drops, ["flock_event entry dropped: its session ended", "remote seen dropped: its session ended"]);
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

// ── rv-70 ──

/** Pi's message for an ended session's API and ctx (loader.js assertActive, runner.invalidate). */
const STALE = "This extension ctx is stale after session replacement or reload.";
/** Pi invalidated `s`: its API throws on every write, as Pi's does; returns how many writes it refused. */
function invalidate(s: Session) {
  let refused = 0;
  for (const key of ["sendMessage", "sendUserMessage", "appendEntry"]) s.api[key] = () => { refused++; throw new Error(STALE); };
  return () => refused;
}
const statusTimer = () => (globalThis as any)[STATUS_INTERVAL_KEY];
/** A non-interactive child stalled for 2 minutes: the status timer's next tick steers about it. */
const stalled = (name: string) => {
  const now = Date.now();
  return child(name, fixture.root, undefined, { interactive: false, statusState: { ...createStatusState({ startTimeMs: now - 120_000 }), firstObservationAtMs: now - 120_000 } });
};
/** Every file of `sessionFile`'s child (inbox, archive, reports, orders, loadout), with its bytes. */
function childFiles(sessionFile: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (path: string) => {
    if (statSync(path).isDirectory()) for (const name of readdirSync(path)) walk(join(path, name));
    else files[path] = readFileSync(path, "utf8");
  };
  for (const name of readdirSync(dirname(sessionFile))) if (name.startsWith(`${sessionFile.slice(dirname(sessionFile).length + 1)}`)) walk(join(dirname(sessionFile), name));
  return files;
}

describe("rv-70: timers, remote actions and completions of an ended session", () => {
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => void uncaught.push(error);
  let restoreEnv = () => {};
  beforeEach(() => {
    uncaught.length = 0;
    process.on("uncaughtException", onUncaught);
  });
  afterEach(() => {
    process.off("uncaughtException", onUncaught);
    stopStatusRefresh();
    runningSubagents.clear();
    restoreEnv();
    restoreEnv = () => {};
  });

  it("a due reminder on a timer whose session ended: nothing thrown or sent, the timer stops", async () => {
    // The child's pane says `reported` with order 1 open for an hour: its idle-order reminder is due at the next tick.
    restoreEnv = setEnv({ TMUX: "/tmp/flock-fake,1,0", TMUX_PANE: "%1" });
    fixture.tmux.write(() => `case "$*" in *@pi-child-phase*) echo "%42 reported";; esac`);
    const a = session("rv70-rem-a");
    const api = child("api", fixture.root, undefined, { surface: "%42", reminders: new Map([["order:wo-1", { since: 0, fired: false }]]) });
    runningSubagents.set("api", api);
    startStatusRefresh(a.api);
    assert.ok(statusTimer(), "A's timer runs");
    // A's timer outlived its session (started during the quit's wait): A ended, Pi invalidated it.
    const refused = invalidate(a);
    live.pi = null;
    await until(() => !statusTimer(), "the timer stops itself", 5_000);
    assert.equal(refused(), 0, "nothing sent through A's invalidated API");
    assert.deepEqual(uncaught, []);
    assert.ok(drops.includes("status refresh tick dropped: its session ended"), drops.join("\n"));
  });

  it("a status send that throws (Pi's assertActive) is caught and logged, and the timer stops", async () => {
    const a = session("rv70-throw-a");
    runningSubagents.set("web", stalled("web"));
    const refused = invalidate(a);
    startStatusRefresh(a.api);
    await until(() => !statusTimer(), "the timer stops", 5_000);
    assert.equal(refused(), 1, "the steer was tried once");
    assert.deepEqual(uncaught, []);
    assert.ok(drops.includes("status refresh stopped: its tick threw"), drops.join("\n"));
    await a.shutdown("quit");
  });

  it("a reopen that ends after A's shutdown: no A timer or watcher; B's status refresh starts and steers; nothing uncaught", async () => {
    restoreEnv = setEnv({ TMUX: "/tmp/flock-fake,1,0", PI_SUBAGENT_SHELL_READY_DELAY_MS: "300" });
    fixture.tmux.write(() => `case "$*" in *split-window*) echo "%42";; *display-message*|*capture-pane*) exit 1;; esac`);
    const a = session("rv70-reopen-a");
    a.lead.ctx.hasUI = true;
    const cwd = join(fixture.root, "repo-api");
    mkdirSync(cwd, { recursive: true });
    const sessionFile = join(fixture.root, "api-closed.jsonl");
    writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: "sid-api" })}\n`);
    writeSubagentLoadout(sessionFile, { agent: null, toolAllowlist: null, model: null, thinking: null, systemPromptMode: null, identity: null, spawnable: null, autoExit: false, cwd } as any);
    registerName(a.registryDir, "api", { sessionFile, sessionId: "sid-api", lastOrder: 1, tmuxSocket: join(fixture.root, "tmux.sock") });
    // The reopen waits for the new pane's shell; meanwhile the user starts a new session.
    const reopening = resumeSubagent(a.api, a.lead.ctx, "api", { message: "Goal: again", autoSpawn: true }, undefined);
    await a.shutdown("new");
    const refused = invalidate(a);
    const b = session("rv70-reopen-b");
    const reopened = await reopening;
    assert.equal((reopened.details as any).status, "started", "its pane opened (A's next start reconnects it)");
    assert.equal(statusTimer(), null, "no timer for A");
    assert.deepEqual([...runningSubagents.values()].map((item) => item.name), [], "not watched in B");
    // B's own child: B's status refresh starts and steers in B.
    runningSubagents.set("web", stalled("web"));
    startStatusRefresh(b.api);
    await until(() => b.of("subagent_status").length === 1, "B's status steer", 5_000);
    assert.equal(refused(), 0, "nothing through A's API");
    assert.deepEqual(uncaught, []);
    assert.ok(drops.includes("status refresh dropped: its session ended"), drops.join("\n"));
    assert.ok(drops.includes("api's watcher dropped: its session ended"), drops.join("\n"));
    await b.shutdown("quit");
  });

  it("an order or answer from A's poller to a same-named child in B: refused at entry, A's ctx and UI never read", async () => {
    const a = session("rv70-remote-a");
    const reads: string[] = [];
    // A's ctx once Pi invalidated it: every read throws.
    const staleCtx = new Proxy({}, { get: (_, key) => { reads.push(String(key)); throw new Error(STALE); } });
    const remote = testApi.telegramRemote()(staleCtx);
    const b = await switchTo(a, "new", "rv70-remote-b");
    const api = child("api", fixture.root, undefined, { questions: new Map([["q-1", { re: "wo-1", audience: "orchestrator" }]]) });
    runningSubagents.set("api", api);
    assert.throws(() => remote.order("api", "Goal: x"), /^Error: its lead session ended$/);
    assert.throws(() => remote.answer("api/q-1", { kind: "question", text: "yes" }), /^Error: its lead session ended$/);
    assert.deepEqual(reads, []);
    assert.deepEqual(queuedInbox(api.sessionFile), [], "nothing sent to the child");
    assert.ok(api.questions.has("q-1"), "its question stays open");
    assert.deepEqual(b.lead.entries, []);
    assert.deepEqual(drops, ["remote order dropped: its session ended", "remote answer dropped: its session ended"]);
    await b.shutdown("quit");
  });

  it("WT-1: a stale completion (watched for A, done after A lost its session) doesn't trigger the auto-prune; one in its own session does, once", async (t) => {
    const a = session("rv70-prune-a");
    t.after(() => { live.pi = a.api; return a.shutdown("quit"); });
    const closed: string[] = [];
    onChildClosed((running) => closed.push(running.name)); // after A's start, which sets its own
    reportWhenDone(child("api", fixture.root), a.api); // A's watcher, its pane still there
    await settle();
    // A's session ends under its watcher (without the shutdown's abort: the completion lands in the gap SC-2 guards).
    live.pi = createMockExtensionApi().api;
    fixture.tmux.write(() => `case "$*" in *capture-pane*|*display-message*) exit 1;; esac`);
    await until(() => drops.some((line) => line.includes("api's completion dropped")), "A's watcher saw it end");
    await settle();
    assert.deepEqual(closed, [], "no hook on a stale completion");
    live.pi = a.api;
    reportWhenDone(child("web", fixture.root), a.api);
    await until(() => closed.length > 0, "A's own completion");
    await settle();
    assert.deepEqual(closed, ["web"]);
    assert.equal(a.of("subagent_result").length + a.of("subagent_undelivered").length > 0, true, "its close note went to A");
  });

  it("a completion after A ended: inbox, archive and reports byte-identical; the lead that resumes A closes it once", async () => {
    // The child's pane is gone: a watcher sees it at its first look.
    fixture.tmux.write(() => `case "$*" in *capture-pane*|*display-message*) exit 1;; esac`);
    const a = session("rv70-done-a");
    const api = child("api", fixture.root);
    registerName(a.registryDir, "api", { sessionFile: api.sessionFile, sessionId: null, lastOrder: 1, tmuxSocket: join(fixture.root, "tmux.sock") });
    queueInboxMessage(api.sessionFile, { v: 2, id: "wo-2", kind: "order", text: "Goal: more" } as any);
    const b = await switchTo(a, "new", "rv70-done-b");
    const before = childFiles(api.sessionFile);
    reportWhenDone(api, a.api); // the late reopen's watcher of A
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(childFiles(api.sessionFile), before, "nothing archived, moved or saved");
    assert.deepEqual(b.lead.entries, []);
    const resumed = await switchTo(b, "resume", "rv70-done-a");
    await settle();
    const closes = resumed.of("subagent_undelivered");
    assert.equal(closes.length, 1, "one close, in the resumed A");
    assert.match(closes[0].content, /wo-1 \(accepted\)/);
    assert.match(closes[0].content, /Goal: more/);
    assert.deepEqual(queuedInbox(api.sessionFile), [], "its inbox moved once");
    await resumed.shutdown("quit");
  });
});
