// CX-1: a reused child whose context is over flock.defaults.childCompactAtTokens (250000 by default) compacts once,
// at the clean boundary after its final report on an order, before the next order reaches its model. The lead gets one
// Feed line; nothing else changes: no compaction mid-order, for an auto-exit child, the lead, or with the setting 0.
import { createMockExtensionApi, loadChildExtension, queuedInbox, setEnv } from "./helpers.ts";
import { child, fixture, lead } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { childOrders, deliverPendingReport, setOrderState } from "../pi-extension/subagents/orders.ts";
import { deliverReports } from "../pi-extension/subagents/reports.ts";
import { queueInboxMessage } from "../pi-extension/subagents/child-inbox.ts";
import { flockEvents, loadEvents } from "../pi-extension/subagents/events.ts";
import { eventLine } from "../pi-extension/subagents/feed.ts";
import { setEmoji } from "../pi-extension/subagents/flair.ts";
import { statusConfig } from "../pi-extension/subagents/state.ts";
import { parseStatusConfig } from "../pi-extension/subagents/status.ts";
import { CHILD_COMPACT_INSTRUCTIONS, COMPACT_DEADLINE_MS, COMPACT_GRACE_MS } from "../pi-extension/subagents/child-compact.ts";

const configured = statusConfig.childCompactAtTokens;
beforeEach(() => {
  loadEvents([]);
  mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
});
afterEach(() => {
  statusConfig.childCompactAtTokens = configured;
  mock.timers.reset();
});

const ENV = ["PI_SUBAGENT_SESSION", "PI_SUBAGENT_AUTO_EXIT", "PI_SUBAGENT_NAME", "PI_SUBAGENT_AGENT", "PI_SUBAGENT_ORDER", "PI_SUBAGENT_GOAL", "TMUX_PANE"];

/**
 * A persistent child on order wo-1 in a fake Pi whose context holds `tokens` (null: unknown). `compact` records each
 * call; `finish()` / `fail()` end the running one as Pi's ctx.compact does (its onComplete / onError). `isIdle` ignores
 * the compaction on purpose: flock must hold the inbox itself (answers go in even when Pi is busy).
 */
/** `cancels`: ctx.abort() cancels a running compaction as Pi does (its onError, `Compaction cancelled`); false: it hangs on. */
async function bootChild(opts: { autoExit?: boolean; tokens?: number | null; sessionFile?: string; cancels?: boolean } = {}) {
  const sessionFile = opts.sessionFile ?? join(fixture.root, "api.jsonl");
  const restore = setEnv({
    ...Object.fromEntries(ENV.map((key) => [key, undefined])),
    PI_SUBAGENT_SESSION: sessionFile,
    PI_SUBAGENT_NAME: "api",
    PI_SUBAGENT_ORDER: "wo-1",
    PI_SUBAGENT_AUTO_EXIT: opts.autoExit ? "1" : undefined,
  });
  const userMessages: string[] = [];
  let running = false;
  let tokens = opts.tokens === undefined ? 300_000 : opts.tokens;
  const compacts: any[] = [];
  let shutdowns = 0;
  let aborts = 0;
  const ctx = {
    hasUI: false,
    isIdle: () => !running,
    abort() {
      aborts++;
      if (opts.cancels !== false && compacts.length) compacts.at(-1).onError(new Error("Compaction cancelled"));
    },
    shutdown: () => { shutdowns++; },
    getContextUsage: () => ({ tokens, contextWindow: 1_000_000, percent: tokens == null ? null : tokens / 10_000 }),
    compact: (options: any) => compacts.push(options),
    sessionManager: { getBranch: () => [] },
    ui: { setWidget() {}, setStatus() {}, notify() {} },
  };
  const loaded = await loadChildExtension((api) => {
    api.sendUserMessage = (text: string) => userMessages.push(text);
  });
  loaded.fire("session_start", {}, ctx);
  restore();
  // The env as in the child's pane while its handlers run, and only then: each test boots several children.
  const fire = (event: string, payload: any = {}) => {
    const back = setEnv({ PI_SUBAGENT_SESSION: sessionFile });
    try {
      loaded.fire(event, payload, ctx);
    } finally {
      back();
    }
  };
  loaded.closeAfterTest(() => fire("session_shutdown", {}));
  const start = (text: string) => {
    fire("input", { text, source: "extension" });
    running = true;
    fire("agent_start");
  };
  const end = (reply: string, stopReason = "stop") => {
    running = false;
    fire("agent_end", { messages: [{ role: "assistant", stopReason, content: [{ type: "text", text: reply }], ...(stopReason === "error" ? { errorMessage: "overloaded" } : {}) }] });
    fire("agent_settled", { aborted: stopReason === "aborted" });
  };
  return {
    sessionFile, userMessages, compacts, start, end, fire, tools: loaded.tools,
    shutdowns: () => shutdowns,
    aborts: () => aborts,
    setTokens: (next: number | null) => { tokens = next; },
    /** The running compaction succeeds: Pi's result (tokensBefore, estimatedTokensAfter). */
    finish: (before = 300_000, after = 42_000) => compacts.at(-1).onComplete({ summary: "s", firstKeptEntryId: "e", tokensBefore: before, estimatedTokensAfter: after }),
    fail: (message: string) => compacts.at(-1).onError(new Error(message)),
    tick: (times = 1) => { for (let i = 0; i < times; i++) mock.timers.tick(500); },
    /** `ms` of time, the inbox ticking every 500 ms. */
    wait: (ms: number) => { for (let t = 0; t < ms; t += 500) mock.timers.tick(500); },
    send: (message: object) => queueInboxMessage(sessionFile, { v: 2, ...message } as any),
    reports(): any[] {
      const out: any[] = [];
      deliverReports(sessionFile, (payload) => out.push(payload));
      return out.map(({ seq, ...payload }) => payload);
    },
  };
}

describe("child compaction between orders (CX-1)", () => {
  it("config: defaults to 250000; a non-negative integer, 0 off; anything else is rejected", () => {
    assert.equal(parseStatusConfig({ status: { enabled: true } }).childCompactAtTokens, 250_000);
    assert.equal(configured, 250_000, "config.json.example");
    const parse = (childCompactAtTokens: unknown) => parseStatusConfig({ status: { enabled: true }, flock: { defaults: { childCompactAtTokens } } });
    assert.equal(parse(20_000).childCompactAtTokens, 20_000);
    assert.equal(parse(0).childCompactAtTokens, 0);
    for (const bad of [-1, 1.5, "250000", null, true, Infinity]) {
      assert.throws(() => parse(bad), /flock\.defaults\.childCompactAtTokens must be a positive integer \(tokens\) or 0 \(off\)/, String(bad));
    }
  });

  it("over the threshold after the final report: ctx.compact once, with the fixed instructions, after the report", async () => {
    const api = await bootChild({ tokens: 300_000 });
    api.start("[orchestrator order wo-1]\nGoal: one");
    assert.equal(api.compacts.length, 0, "never while the order runs");
    api.end("Status: done\nBranch/commit: feat/x@abc1234");
    assert.equal(api.compacts.length, 1);
    assert.equal(api.compacts[0].customInstructions, CHILD_COMPACT_INSTRUCTIONS);
    for (const keep of ["convention", "command", "decision", "branch", "loose end"]) assert.match(CHILD_COMPACT_INSTRUCTIONS, new RegExp(keep, "i"), keep);
    assert.match(CHILD_COMPACT_INSTRUCTIONS, /drop/i);
    assert.deepEqual(api.reports().map((report) => report.state), ["accepted", "report"], "the report went first; nothing about the compaction yet");
    api.finish(300_000, 42_000);
    assert.deepEqual(api.reports(), [{ v: 2, state: "compacted", before: 300_000, after: 42_000, report: "context compacted 300k → ~42k" }]);
    // Settling again without a new order (a typed turn) is no second compaction.
    api.start("what now?");
    api.end("Nothing.");
    assert.equal(api.compacts.length, 1);
  });

  it("no compaction: under or at the threshold, tokens unknown, the setting 0", async () => {
    for (const [tokens, limit] of [[200_000, 250_000], [250_000, 250_000], [null, 250_000], [900_000, 0]] as const) {
      statusConfig.childCompactAtTokens = limit;
      const api = await bootChild({ tokens, sessionFile: join(fixture.root, `api-${tokens}-${limit}.jsonl`) });
      api.start("[orchestrator order wo-1]\nGoal: one");
      api.end("Status: done");
      assert.equal(api.compacts.length, 0, `${tokens} tokens, limit ${limit}`);
    }
  });

  it("no compaction after an order the human stopped (Esc) or a model error ended", async () => {
    for (const stopReason of ["aborted", "error"]) {
      const api = await bootChild({ tokens: 300_000, sessionFile: join(fixture.root, `api-${stopReason}.jsonl`) });
      api.start("[orchestrator order wo-1]\nGoal: one");
      api.end("Status: done", stopReason);
      assert.equal(api.reports().filter((report) => report.state === "report").length, 1, `${stopReason}: reported`);
      assert.equal(api.compacts.length, 0, stopReason);
    }
  });

  it("no compaction for an auto-exit child (it shuts down instead) or the lead", async () => {
    const worker = await bootChild({ autoExit: true, tokens: 900_000 });
    worker.start("task");
    worker.end("done");
    assert.equal(worker.compacts.length, 0);
    assert.equal(worker.shutdowns(), 1);
    // The lead runs index.ts; a fake ctx.compact there is never called.
    const pi = lead();
    const compacts: unknown[] = [];
    const ctx = { ...pi.lead.ctx, shutdown() {}, getContextUsage: () => ({ tokens: 900_000 }), compact: (options: unknown) => compacts.push(options) };
    for (const fn of pi.handlers.get("agent_settled") ?? []) await fn({ type: "agent_settled", aborted: false }, ctx);
    // And the child extension without PI_SUBAGENT_SESSION.
    const bare = createMockExtensionApi();
    (await import("../pi-extension/subagents/subagent-done.ts")).default(bare.api);
    const restore = setEnv({ PI_SUBAGENT_SESSION: undefined });
    try {
      bare.fire("agent_start", {}, ctx);
      bare.fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Status: done" }] }] }, ctx);
      bare.fire("agent_settled", { aborted: false }, ctx);
      bare.fire("session_shutdown", {}, ctx);
    } finally {
      restore();
    }
    assert.deepEqual(compacts, []);
  });

  it("no compaction mid-order: an open question parks the order; the answer's final report compacts, once", async () => {
    const api = await bootChild({ tokens: 300_000 });
    api.start("[orchestrator order wo-1]\nGoal: one");
    const back = setEnv({ PI_SUBAGENT_SESSION: api.sessionFile });
    try {
      await api.tools.get("ask_question").execute("q", { question: "Which API?" }, undefined, undefined, { hasUI: false });
    } finally {
      back();
    }
    api.end("Waiting for the answer.");
    assert.equal(api.compacts.length, 0, "parked on its question: still mid-order");
    api.send({ id: "m-1", kind: "answer", re: "q-1", text: "v2" });
    api.tick();
    api.start(api.userMessages.at(-1)!);
    api.end("Status: blocked\nOpen questions: v3?");
    assert.equal(api.compacts.length, 1);
    api.finish();
    // A2-25: a typed follow-up report on the same order is no second compaction.
    api.start("go on");
    api.end("Status: done");
    assert.equal(api.reports().filter((report) => report.followUp).length, 1);
    assert.equal(api.compacts.length, 1, "never twice for one order");
  });

  for (const outcome of ["success", "failure"] as const) {
    it(`a queued order waits for the compaction and is delivered exactly once after it (${outcome})`, async () => {
      const api = await bootChild({ tokens: 300_000 });
      api.start("[orchestrator order wo-1]\nGoal: one");
      api.end("Status: done");
      api.send({ id: "wo-2", kind: "order", text: "Goal: two" });
      api.send({ id: "m-2", kind: "info", text: "fyi" });
      api.tick(5);
      assert.deepEqual(api.userMessages, [], "held while compacting");
      assert.deepEqual(queuedInbox(api.sessionFile).map((message) => message.id), ["wo-2", "m-2"], "still queued, in order");
      if (outcome === "success") api.finish();
      else api.fail("provider overloaded");
      api.tick(5);
      assert.deepEqual(api.userMessages, ["[orchestrator order wo-2]\nGoal: two"]);
      assert.deepEqual(queuedInbox(api.sessionFile), []);
      api.start(api.userMessages[0]);
      api.tick(3);
      api.setTokens(100_000);
      api.end("Status: done (two)");
      api.tick(3);
      assert.equal(api.userMessages.length, 1, "once");
      assert.deepEqual(api.reports().map((report) => [report.re, report.state]), [
        ["wo-1", "accepted"], ["wo-1", "report"], [undefined, "compacted"], ["wo-2", "accepted"], ["wo-2", "report"],
      ]);
      assert.equal(api.compacts.length, 1, "wo-2 ended under the threshold");
    });
  }

  it("a compact call that throws is a failure note, and the inbox opens again", async () => {
    const api = await bootChild({ tokens: 300_000 });
    api.start("[orchestrator order wo-1]\nGoal: one");
    api.compacts.push = () => { throw new Error("No model selected."); };
    api.end("Status: done");
    api.send({ id: "wo-2", kind: "order", text: "Goal: two" });
    api.tick();
    assert.deepEqual(api.userMessages, ["[orchestrator order wo-2]\nGoal: two"]);
    assert.deepEqual(api.reports().filter((report) => report.state === "compacted").map(({ reason, report }) => [reason, report]), [["model error", "context compaction failed: model error"]]);
  });

  it("child side: a failure reason is one of a fixed few, never Pi's raw text; raw paths never leave the pane", async () => {
    for (const [message, reason] of [
      ["EACCES: open '/tmp'", "failed"],
      ["ENOENT /Users/me/.pi/agent/x/y.json", "failed"],
      ["Summarization failed: 529 overloaded", "model error"],
      ["Compaction cancelled", "cancelled"],
    ] as const) {
      const api = await bootChild({ tokens: 300_000, sessionFile: join(fixture.root, `api-${reason}-${message.length}.jsonl`) });
      api.start("[orchestrator order wo-1]\nGoal: one");
      api.end("Status: done");
      api.fail(message);
      const [note] = api.reports().filter((report) => report.state === "compacted");
      assert.deepEqual(note, { v: 2, state: "compacted", before: 300_000, reason, report: `context compaction failed: ${reason}` }, message);
    }
  });

  it("nothing to compact (session too small, already compacted) is no Feed line, and the inbox opens again", async () => {
    for (const message of ["Nothing to compact (session too small)", "Already compacted"]) {
      const api = await bootChild({ tokens: 300_000, sessionFile: join(fixture.root, `api-${message.length}.jsonl`) });
      api.start("[orchestrator order wo-1]\nGoal: one");
      api.end("Status: done");
      api.send({ id: "wo-2", kind: "order", text: "Goal: two" });
      api.fail(message);
      api.tick();
      assert.deepEqual(api.userMessages, ["[orchestrator order wo-2]\nGoal: two"]);
      assert.deepEqual(api.reports().filter((report) => report.state === "compacted"), [], message);
    }
  });

  it("a compaction that never settles: at the deadline Pi cancels it, and the queued order goes in once", async () => {
    const api = await bootChild({ tokens: 300_000 });
    api.start("[orchestrator order wo-1]\nGoal: one");
    api.end("Status: done");
    api.send({ id: "wo-2", kind: "order", text: "Goal: two" });
    api.wait(COMPACT_DEADLINE_MS - 1000);
    assert.equal(api.aborts(), 0);
    assert.deepEqual(api.userMessages, []);
    api.wait(1000);
    assert.equal(api.aborts(), 1, "cancelled through Pi (ctx.abort → abortCompaction)");
    api.tick(3);
    assert.deepEqual(api.userMessages, ["[orchestrator order wo-2]\nGoal: two"], "once, after Pi confirmed the cancel");
    assert.deepEqual(queuedInbox(api.sessionFile), []);
    api.wait(COMPACT_DEADLINE_MS + COMPACT_GRACE_MS);
    assert.equal(api.userMessages.length, 1);
    assert.equal(api.aborts(), 1);
    assert.deepEqual(api.reports().filter((report) => report.state === "compacted").map(({ reason }) => reason), ["timed out"]);
  });

  it("a compaction Pi can't cancel: the inbox files stay untouched, `stuck` once, and everything goes in once when it ends", async () => {
    const api = await bootChild({ tokens: 300_000, cancels: false });
    api.start("[orchestrator order wo-1]\nGoal: one");
    api.end("Status: done");
    api.send({ id: "wo-2", kind: "order", text: "Goal: two" });
    api.send({ id: "m-1", kind: "info", text: "fyi" });
    api.wait(COMPACT_DEADLINE_MS + COMPACT_GRACE_MS + 60 * 60_000);
    assert.equal(api.aborts(), 1);
    assert.deepEqual(api.userMessages, []);
    assert.deepEqual(queuedInbox(api.sessionFile).map((message) => message.id), ["wo-2", "m-1"], "nothing claimed while it hangs");
    assert.deepEqual(api.reports().filter((report) => report.state === "compacted").map(({ reason, report }) => [reason, report]), [["stuck", "context compaction stuck"]]);
    // Pi settles it at last (here: it finished after all).
    api.finish();
    api.tick(3);
    assert.deepEqual(api.userMessages, ["[orchestrator order wo-2]\nGoal: two"]);
    assert.deepEqual(queuedInbox(api.sessionFile), []);
    assert.deepEqual(api.reports().map(({ state, re }) => [state, re]), [["compacted", undefined], ["accepted", "wo-2"]], "its result, then wo-2 accepted");
  });

  it("a cancel during the compaction closes a queued order at once; nothing reaches the model", async () => {
    const api = await bootChild({ tokens: 300_000 });
    api.start("[orchestrator order wo-1]\nGoal: one");
    api.end("Status: done");
    api.reports();
    api.send({ id: "wo-2", kind: "order", text: "Goal: two" });
    api.send({ id: "wo-3", kind: "order", text: "Goal: three" });
    api.send({ id: "m-3", kind: "cancel", re: "wo-2", text: "stop" });
    api.tick();
    assert.deepEqual(api.reports().map(({ re, status }) => [re, status]), [["wo-2", "cancelled"]]);
    assert.deepEqual(queuedInbox(api.sessionFile).map((message) => message.id), ["wo-3"]);
    assert.deepEqual(api.userMessages, []);
    api.finish();
    api.tick();
    assert.deepEqual(api.userMessages, ["[orchestrator order wo-3]\nGoal: three"]);
  });

  it("FIFO at the boundary: wo-2, then an answer, both held by the compaction: wo-2 goes first, the answer into its run", async () => {
    const api = await bootChild({ tokens: 300_000 });
    api.start("[orchestrator order wo-1]\nGoal: one");
    api.end("Status: done");
    api.send({ id: "wo-2", kind: "order", text: "Goal: two" });
    api.wait(1000);
    api.send({ id: "m-2", kind: "answer", re: "q-9", text: "late answer" });
    api.tick();
    api.fail("provider overloaded");
    api.tick();
    assert.deepEqual(api.userMessages, ["[orchestrator order wo-2]\nGoal: two"]);
    assert.deepEqual(queuedInbox(api.sessionFile).map((message) => message.id), ["m-2"], "the answer waits for the order's run");
    api.start(api.userMessages[0]);
    api.tick();
    assert.deepEqual(api.userMessages, ["[orchestrator order wo-2]\nGoal: two", "[orchestrator answer re q-9]\nlate answer"]);
  });

  it("an answer still unblocks an order parked on its question, ahead of a queued order", async () => {
    const api = await bootChild({ tokens: 300_000 });
    api.start("[orchestrator order wo-1]\nGoal: one");
    const back = setEnv({ PI_SUBAGENT_SESSION: api.sessionFile });
    try {
      await api.tools.get("ask_question").execute("q", { question: "Which API?" }, undefined, undefined, { hasUI: false });
    } finally {
      back();
    }
    api.end("Waiting for the answer.");
    api.send({ id: "wo-2", kind: "order", text: "Goal: two" });
    api.send({ id: "m-1", kind: "answer", re: "q-1", text: "v2" });
    api.tick();
    assert.deepEqual(api.userMessages, ["[orchestrator answer re q-1]\nv2"]);
    api.start(api.userMessages[0]);
    api.end("Status: done");
    assert.equal(api.compacts.length, 1);
    api.finish();
    api.tick();
    assert.deepEqual(api.userMessages.at(-1), "[orchestrator order wo-2]\nGoal: two");
  });

  it("the lead: one Feed line, no message or turn; orders.json is untouched; no absolute path in the line", async () => {
    const pi = lead();
    const running = child("api", fixture.root);
    setOrderState(running, "wo-1", "reported");
    setOrderState(running, "wo-2", "queued");
    const before = readFileSync(`${running.sessionFile}.orders.json`, "utf8");
    const { queueReport } = await import("../pi-extension/subagents/reports.ts");
    queueReport(running.sessionFile, { v: 2, state: "compacted", before: 812_000, after: 120_400, report: "context compacted" } as any);
    queueReport(running.sessionFile, { v: 2, state: "compacted", before: 812_000, reason: "model error", report: "context compaction failed: model error" } as any);
    // A reason outside the fixed set (an older or broken child sending raw error text) is just `failed`.
    queueReport(running.sessionFile, { v: 2, state: "compacted", before: 812_000, reason: "EACCES: open '/tmp'", report: "context compaction failed: EACCES: open '/tmp'" } as any);
    queueReport(running.sessionFile, { v: 2, state: "compacted", before: 812_000, error: "ENOENT /Users/me/x.json", report: "x" } as any);
    queueReport(running.sessionFile, { v: 2, state: "compacted", before: 812_000, reason: "stuck", report: "context compaction stuck" } as any);
    deliverPendingReport(running);
    assert.deepEqual(flockEvents().map(({ kind, level, child, text }) => ({ kind, level, child, text })), [
      { kind: "note", level: "info", child: "api", text: "api compacted 812k → ~120k" },
      { kind: "note", level: "warn", child: "api", text: "api compaction failed: model error" },
      { kind: "note", level: "warn", child: "api", text: "api compaction failed: failed" },
      { kind: "note", level: "warn", child: "api", text: "api compaction failed: failed" },
      { kind: "note", level: "warn", child: "api", text: "api compaction stuck" },
    ]);
    assert.ok(flockEvents().every(({ text }) => !text.includes("/")), "no path, absolute or not");
    assert.equal(pi.sentMessages.length, 0, "Feed only: nothing sent to the lead's model");
    assert.equal(readFileSync(`${running.sessionFile}.orders.json`, "utf8"), before);
    assert.deepEqual([...childOrders(running)].map(([id, { state }]) => [id, state]), [["wo-1", "reported"], ["wo-2", "queued"]]);
    // QO-1: the Feed draws the glyph while emoji are on; the stored text never has it.
    const strip = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "").replace(/^\S+ /, "");
    const source = { seen: () => Infinity, now: () => Date.now() };
    const [done, failed, , , stuck] = flockEvents();
    setEmoji(true);
    try {
      assert.equal(strip(eventLine(source, done)), "📦 api compacted 812k → ~120k");
      assert.equal(strip(eventLine(source, failed)), "📦 api compaction failed: model error");
      assert.equal(strip(eventLine(source, stuck)), "📦 api compaction stuck");
    } finally {
      setEmoji(false);
    }
    assert.equal(strip(eventLine(source, done)), "api compacted 812k → ~120k");
  });
});
