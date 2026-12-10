// Protocol v2: envelope, child inbox, order tracking, nudges, questions and reports (orders.ts, child-inbox.ts, reports.ts).
import { createTestDir, setEnv, createMockExtensionApi, loadChildExtension, fakeTmux, queuedInbox } from "./helpers.ts";
import assert from "node:assert/strict";
import { describe, it, before, beforeEach, afterEach, mock } from "node:test";
import fs from "node:fs";
import { writeFileSync, readFileSync, readdirSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { registerName } from "../pi-extension/subagents/session.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import * as paletteModule from "../pi-extension/subagents/palette.ts";
import { drainInbox, openInbox, pickInbox, queueInboxMessage } from "../pi-extension/subagents/child-inbox.ts";
import { queuedFiles } from "../pi-extension/subagents/reports.ts";
import { steerSubagent, closeNote, handleSubagentSteer, childOrders, setOrderState, deliverPendingReport, openOrdersLabel, deliverPendingQuestion, userClosedNote, sendFinal, sendDueReminders } from "../pi-extension/subagents/orders.ts";
import { runningSubagents } from "../pi-extension/subagents/state.ts";
import { renderFlockPanelLines } from "../pi-extension/subagents/panel.ts";
import { completionMessage } from "../pi-extension/subagents/watch.ts";
import { nextQuestionId, remainingQuestions } from "../pi-extension/subagents/child-question.ts";
import { parseReportFields } from "../pi-extension/subagents/child-report.ts";
import { setTranscriptMode } from "../pi-extension/subagents/transcript.ts";
import { statusConfig as transcriptConfig } from "../pi-extension/subagents/state.ts";

// These tests check the full boxes: transcript full, also in each session they start. The compact lines: transcript.test.ts.
before(() => {
  transcriptConfig.flockDefaults.transcript = "full";
  setTranscriptMode("full");
});

/** A child's orders as id → state, in order. */
const orderStates = (child: any) => Object.fromEntries([...childOrders(child)].map(([id, { state }]) => [id, state]));

/** Make `fs[name]` throw `code` for paths matching `match`, `times` times; returns how often it did. */
function failFs(name: "renameSync" | "readFileSync" | "unlinkSync", match: (path: string) => boolean, code: string, times = 1) {
  const real = fs[name] as any;
  let failures = 0;
  (fs as any)[name] = (path: any, ...rest: any[]) => {
    if (failures < times && match(String(path))) {
      failures++;
      throw Object.assign(new Error(code), { code });
    }
    return real(path, ...rest);
  };
  syncBuiltinESMExports();
  return {
    failures: () => failures,
    restore: () => {
      (fs as any)[name] = real;
      syncBuiltinESMExports();
    },
  };
}
describe("protocol v2 envelope (P-1)", () => {
  it("moves malformed and non-v2 report files aside so later reports still arrive", async () => {
    const { deliverReports, queueReport } = await import("../pi-extension/subagents/reports.ts");
    const dir = createTestDir("flock-rejected-");
    try {
      const sessionFile = join(dir, "s.jsonl");
      mkdirSync(`${sessionFile}.reports`, { recursive: true });
      writeFileSync(join(`${sessionFile}.reports`, "0-a.json"), "{not json");
      writeFileSync(join(`${sessionFile}.reports`, "0-b.json"), JSON.stringify({ report: "v1", aborted: false }));
      queueReport(sessionFile, { v: 2, re: "wo-1", state: "report", report: "ok", aborted: false });
      const out: any[] = [];
      deliverReports(sessionFile, (payload) => out.push(payload));
      assert.deepEqual(out.map((p) => p.report), ["ok"]);
      assert.deepEqual(readdirSync(`${sessionFile}.reports`).sort(), ["0-a.json.rejected", "0-b.json.rejected"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses v2 lines and ignores v1 lines (no `v`)", async () => {
    const { parseInboxLine, parseInbox } = await import("../pi-extension/subagents/reports.ts");
    assert.deepEqual(parseInboxLine('{"v":2,"id":"wo-7","kind":"order","text":"do x"}'), { v: 2, id: "wo-7", kind: "order", text: "do x" });
    assert.deepEqual(parseInboxLine('{"v":2,"id":"m-2","kind":"answer","re":"wo-7","text":"v2"}'), { v: 2, id: "m-2", kind: "answer", re: "wo-7", text: "v2" });
    assert.deepEqual(parseInboxLine('{"v":2,"id":"m-3","kind":"cancel","re":"wo-7","text":""}'), { v: 2, id: "m-3", kind: "cancel", re: "wo-7", text: "" });
    assert.equal(parseInboxLine('{"text":"v1 order"}'), null);
    // A cancel needs `re`; unknown kinds are orders; blanks and junk are skipped.
    assert.equal(parseInboxLine('{"v":2,"id":"m-4","kind":"cancel","text":"stop"}'), null);
    assert.equal(parseInboxLine('{"v":2,"kind":"bogus","text":"x"}')?.kind, "order");
    assert.deepEqual(parseInbox('{"v":2,"text":"a"}\n\nnot json\n{"v":2,"text":"  "}\n{"text":"v1"}\n{"v":2,"id":"m-1","kind":"info","text":"b"}\n').map((m) => m.text), ["a", "b"]);
  });
});

describe("protocol v2 child inbox (P-1, P-2, P-3, P-8)", () => {
  const ENV = ["PI_SUBAGENT_SESSION", "PI_SUBAGENT_AUTO_EXIT", "PI_SUBAGENT_NAME", "PI_SUBAGENT_AGENT", "PI_SUBAGENT_ORDER", "PI_SUBAGENT_GOAL", "TMUX_PANE"];
  const cleanup: Array<() => void> = [];
  beforeEach(() => mock.timers.enable({ apis: ["setInterval"] }));
  afterEach(() => {
    // Newest first: each child's env restore puts back what the one before it set.
    for (const fn of cleanup.splice(0).reverse()) fn();
    mock.timers.reset();
  });

  /** `sessionFile` and `reason` (session_start's): a reloaded child, the same session in a new extension instance. */
  async function bootV2Child(opts: { autoExit?: boolean; beforeStart?: (sessionFile: string) => void; sessionFile?: string; reason?: string } = {}) {
    const sessionFile = opts.sessionFile ?? join(createTestDir("pi-v2-"), "child.jsonl");
    const dir = dirname(sessionFile);
    opts.beforeStart?.(sessionFile);
    const restoreEnv = setEnv({
      ...Object.fromEntries(ENV.map((key) => [key, undefined])),
      PI_SUBAGENT_SESSION: sessionFile,
      PI_SUBAGENT_NAME: "svc",
      PI_SUBAGENT_ORDER: "wo-1",
      PI_SUBAGENT_AUTO_EXIT: opts.autoExit ? "1" : undefined,
    });
    const userMessages: Array<{ text: string; deliverAs?: string }> = [];
    let running = false;
    let aborts = 0;
    const ctx = {
      hasUI: false, isIdle: () => !running, abort: () => { aborts++; },
      sessionManager: { getBranch: () => [] }, ui: { setWidget() {}, setStatus() {} }, shutdown() {},
    };
    const { tools, sentMessages: infos, fire: fireAll } = await loadChildExtension((api) => {
      api.sendUserMessage = (text: string, options?: any) => userMessages.push({ text, deliverAs: options?.deliverAs });
    });
    const fire = (event: string, payload: any = {}) => { fireAll(event, payload, ctx); };
    fire("session_start", opts.reason ? { reason: opts.reason } : {});
    cleanup.push(() => {
      fire("session_shutdown");
      restoreEnv();
      rmSync(dir, { recursive: true, force: true });
    });
    const { deliverReports } = await import("../pi-extension/subagents/reports.ts");
    const start = (text: string) => {
      fire("input", { text, source: "extension" });
      running = true;
      fire("agent_start");
    };
    const end = (reply: string, stopReason = "stop") => {
      running = false;
      fire("agent_end", { messages: [{ role: "assistant", stopReason, content: [{ type: "text", text: reply }] }] });
      fire("agent_settled", { aborted: false });
    };
    return {
      sessionFile, userMessages, infos, start, end, tools,
      input: (text: string, source: string) => fire("input", { text, source }),
      fire,
      aborts: () => aborts,
      /** Run the last message the child submitted as a turn. */
      run: (reply: string) => { start(userMessages.at(-1)!.text); end(reply); },
      tick: () => mock.timers.tick(500),
      send: (message: object) => queueInboxMessage(sessionFile, { v: 2, ...message } as any),
      /** Messages still queued in the inbox dir, oldest first. */
      queued: () => queuedFiles(`${sessionFile}.inbox.d`).map((file) => JSON.parse(readFileSync(file, "utf8"))),
      ask: (question: string) => tools.get("ask_question").execute("q", { question }, undefined, undefined, ctx),
      /** Terminal report numbers (RX-1 `seq`) seen by reports(), which leaves them out of the payloads. */
      seqs: [] as number[],
      reports(): any[] {
        const out: any[] = [];
        deliverReports(sessionFile, (payload) => out.push(payload));
        return out.map(({ seq, ...payload }) => {
          if (seq !== undefined) this.seqs.push(seq);
          return payload;
        });
      },
    };
  }

  it("acks and reports the spawn order, then runs two queued orders as two turns with two reports", async () => {
    const child = await bootV2Child();
    child.start("task");
    child.end("Status: done (task)");
    child.send({ id: "wo-2", kind: "order", text: "Goal: two" });
    child.send({ id: "wo-3", kind: "order", text: "Goal: three" });
    child.tick();
    assert.deepEqual(child.userMessages, [{ text: "[orchestrator order wo-2]\nGoal: two", deliverAs: "followUp" }]);
    assert.deepEqual(child.queued().map((message: any) => message.id), ["wo-3"], "the next order waits in the inbox");
    child.start(child.userMessages[0].text);
    child.tick(); // running: no second order mid-turn
    assert.equal(child.userMessages.length, 1);
    child.end("Status: done (two)");
    child.tick();
    assert.equal(child.userMessages[1].text, "[orchestrator order wo-3]\nGoal: three");
    child.run("Status: done (three)");
    child.tick();
    assert.equal(child.userMessages.length, 2);
    assert.deepEqual(child.reports(), [
      { v: 2, re: "wo-1", state: "accepted" },
      { v: 2, re: "wo-1", state: "report", report: "Status: done (task)", aborted: false, fields: { status: "done" } },
      { v: 2, re: "wo-2", state: "accepted" },
      { v: 2, re: "wo-2", state: "report", report: "Status: done (two)", aborted: false, fields: { status: "done" } },
      { v: 2, re: "wo-3", state: "accepted" },
      { v: 2, re: "wo-3", state: "report", report: "Status: done (three)", aborted: false, fields: { status: "done" } },
    ]);
    assert.deepEqual(child.seqs, [1, 2, 3], "terminal reports are numbered");
  });

  it("A2-7: after /reload an idle child still takes orders, and a turn typed in its pane reports nothing", async () => {
    const child = await bootV2Child();
    child.start("task");
    child.end("Status: done (task)");
    assert.deepEqual(child.reports().map((report: any) => [report.re, report.state]), [["wo-1", "accepted"], ["wo-1", "report"]]);
    child.fire("session_shutdown", { reason: "reload" });

    const reloaded = await bootV2Child({ sessionFile: child.sessionFile, reason: "reload" });
    reloaded.send({ id: "wo-2", kind: "order", text: "Goal: two" });
    reloaded.tick();
    assert.deepEqual(reloaded.userMessages.map((message) => message.text), ["[orchestrator order wo-2]\nGoal: two"], "the inbox is open");
    reloaded.run("Status: done (two)");
    assert.deepEqual(reloaded.reports().map((report: any) => [report.re, report.state, report.report]), [["wo-2", "accepted", undefined], ["wo-2", "report", "Status: done (two)"]]);
    reloaded.fire("session_shutdown", { reason: "reload" });

    const again = await bootV2Child({ sessionFile: child.sessionFile, reason: "reload" });
    again.start("what changed?");
    again.end("Nothing.");
    assert.deepEqual(again.reports(), [], "the human's turn is not a report on the launch order");
  });

  it("delivers info as a nextTurn message with no turn and no report, even mid-run", async () => {
    const child = await bootV2Child();
    child.start("task");
    child.send({ id: "m-1", kind: "info", text: "fyi: api moved" });
    child.tick();
    child.end("Status: done");
    child.reports();
    child.send({ id: "m-2", kind: "info", text: "fyi: idle" });
    child.tick();
    assert.deepEqual(child.infos.map(({ message, options }) => [message.customType, message.content, message.display, options]), [
      ["orchestrator_info", "[orchestrator info m-1]\nfyi: api moved", true, { deliverAs: "nextTurn" }],
      ["orchestrator_info", "[orchestrator info m-2]\nfyi: idle", true, { deliverAs: "nextTurn" }],
    ]);
    assert.deepEqual(child.userMessages, []);
    assert.deepEqual(child.reports(), []);
  });

  it("shows info under a plain heading, never the m-N header the model reads (UX2-11)", async () => {
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme("dark", false);
    const { registeredMessageRenderers } = await loadChildExtension();
    const renderer = registeredMessageRenderers.find((entry: any) => entry.name === "orchestrator_info")?.renderer;
    assert.ok(renderer, "the child renders orchestrator_info itself");
    const theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t };
    const lines = renderer({ customType: "orchestrator_info", content: "[orchestrator info m-3]\nfyi: api moved to wo-2's branch", display: true }, { expanded: false, outputPad: 1 }, theme)
      .render(60).map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "").trim()).filter(Boolean);
    assert.deepEqual(lines, ["Info from the lead", "fyi: api moved to wo-2's branch"], "the text itself stays verbatim");
  });

  it("shows the maybe-delivered note's orders, answers and info as headings, not raw headers (A2-29)", async () => {
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme("dark", false);
    const { registeredMessageRenderers } = await loadChildExtension();
    const renderer = registeredMessageRenderers.find((entry: any) => entry.name === "orchestrator_info")?.renderer;
    const theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t };
    const content = "[orchestrator info]\n2 message(s) were taken before a restart:\n\n1. [orchestrator order wo-2] Goal: two\n\n2. [orchestrator answer re q-3] v2\n\n3. [orchestrator info m-4] fyi";
    const text = renderer({ customType: "orchestrator_info", content, display: true }, { expanded: false, outputPad: 1 }, theme)
      .render(80).map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "").trim()).filter(Boolean).join("\n");
    assert.doesNotMatch(text, /\[orchestrator/);
    assert.match(text, /1\. Order from the lead · order 2 Goal: two/);
    assert.match(text, /2\. Answer from the lead · question 3 v2/);
    assert.match(text, /3\. Info from the lead fyi/);
  });

  it("shows orders and answers under a plain heading; the model keeps the envelope (A2-22)", async () => {
    const { markdownTransformers } = await loadChildExtension();
    assert.equal(markdownTransformers.length, 1);
    const [{ transformer, options }] = markdownTransformers;
    assert.deepEqual(options, { messageTypes: ["user"] }, "user messages only");
    assert.equal(transformer("[orchestrator order wo-7]\nGoal: x"), "**Order from the lead · order 7**\n\nGoal: x");
    assert.equal(transformer("[orchestrator order]\nGoal: x"), "**Order from the lead**\n\nGoal: x");
    // Several answers land in one message.
    assert.equal(transformer("[orchestrator answer re q-2]\nv2\n\n[orchestrator answer]\nok"), "**Answer from the lead · question 2**\n\nv2\n\n**Answer from the lead**\n\nok");
    // Typed text and a header mid-line stay as they are.
    for (const text of ["fix wo-7 please", "see [orchestrator order wo-7] above", "[orchestrator info m-3] fyi"]) assert.equal(transformer(text), text);
    // Info reads like the info box, without its m-N id (A2-29).
    assert.equal(transformer("[orchestrator info m-3]\nfyi"), "**Info from the lead**\n\nfyi");
    assert.equal(transformer("[orchestrator info]\nfyi"), "**Info from the lead**\n\nfyi");
  });

  it("continues the current order with an answer and sends one report for it", async () => {
    const child = await bootV2Child();
    child.start("task");
    await child.ask("v1 or v2?");
    child.end("Asked.");
    child.send({ id: "m-1", kind: "answer", re: "wo-1", text: "v2" });
    child.tick();
    assert.deepEqual(child.userMessages, [{ text: "[orchestrator answer re wo-1]\nv2", deliverAs: "followUp" }]);
    child.run("Status: done");
    // Mid-run answers are steered into the run.
    child.start("[orchestrator order wo-2]\nnext");
    child.send({ id: "m-2", kind: "answer", text: "also v3" });
    child.tick();
    assert.deepEqual(child.userMessages[1], { text: "[orchestrator answer]\nalso v3", deliverAs: "steer" });
    child.end("Status: done (two)");
    assert.deepEqual(child.reports().filter((r) => r.state === "report").map(({ re, report }) => [re, report]), [["wo-1", "Status: done"], [undefined, "Status: done (two)"]]);
  });

  it("cancels the running order, a queued order, and ignores an unknown one", async () => {
    const child = await bootV2Child();
    child.start("task");
    child.send({ id: "m-1", kind: "cancel", re: "wo-1", text: "" });
    child.tick();
    assert.equal(child.aborts(), 1);
    child.end("Stopped midway", "aborted");
    assert.deepEqual(child.reports().at(-1), { v: 2, re: "wo-1", state: "report", status: "cancelled", report: "Stopped midway", aborted: true, fields: { status: "cancelled" } });

    child.send({ id: "wo-2", kind: "order", text: "two" });
    child.tick();
    child.start(child.userMessages[0].text);
    child.send({ id: "wo-3", kind: "order", text: "three" });
    child.send({ id: "m-2", kind: "cancel", re: "wo-3", text: "" });
    child.send({ id: "m-3", kind: "cancel", re: "wo-9", text: "" });
    child.tick();
    assert.equal(child.aborts(), 1);
    assert.deepEqual(child.queued(), [], "the cancelled order left the queue");
    assert.deepEqual(child.reports().map(({ re, state, status }) => [re, state, status]), [
      ["wo-2", "accepted", undefined],
      ["wo-3", "report", "cancelled"],
      ["wo-9", "report", "unknown-order"],
    ]);
    child.end("Status: done (two)");
    child.tick();
    assert.equal(child.userMessages.length, 1, "wo-3 never runs");
    assert.deepEqual(child.reports().map(({ re, status }) => [re, status]), [["wo-2", undefined]]);
  });

  it("keeps a message the parent was still writing while the child took the inbox (A1-03)", async () => {
    const child = await bootV2Child();
    child.start("task");
    await child.ask("v1 or v2?");
    child.end("Asked.");
    const running = { name: "svc", surface: "%none", sessionFile: child.sessionFile } as any;
    assert.deepEqual(steerSubagent(running, "fyi", { id: "m-1", kind: "info" }), { ok: true });
    // The parent's send opens its file, the child takes the inbox, then the send writes and returns success.
    const real = { appendFileSync: fs.appendFileSync, writeFileSync: fs.writeFileSync };
    let raced = false;
    const racing = (name: keyof typeof real) => (path: any, data: any, options?: any) => {
      if (raced || !String(path).startsWith(`${child.sessionFile}.inbox`)) return (real[name] as any)(path, data, options);
      raced = true;
      const fd = fs.openSync(path, name === "appendFileSync" ? "a" : "w");
      child.tick();
      fs.writeSync(fd, data);
      fs.closeSync(fd);
    };
    Object.assign(fs, { appendFileSync: racing("appendFileSync"), writeFileSync: racing("writeFileSync") });
    syncBuiltinESMExports();
    try {
      assert.deepEqual(steerSubagent(running, "v2", { id: "m-2", kind: "answer", re: "wo-1" }), { ok: true });
    } finally {
      Object.assign(fs, real);
      syncBuiltinESMExports();
    }
    assert.ok(raced, "the child drained while the send was open");
    assert.deepEqual(child.infos.map(({ message }) => message.content), ["[orchestrator info m-1]\nfyi"]);
    child.tick();
    assert.deepEqual(child.userMessages, [{ text: "[orchestrator answer re wo-1]\nv2", deliverAs: "followUp" }]);
  });

  it("archives a pre-upgrade inbox (taken, requeue, hard-linked inbox) at start, lists each message once, and runs none", async () => {
    const order = JSON.stringify({ v: 2, id: "wo-2", kind: "order", text: "Goal: old\nmore" });
    const info = JSON.stringify({ v: 2, id: "m-1", kind: "info", text: "fyi" });
    const child = await bootV2Child({
      beforeStart: (sessionFile) => {
        const inbox = `${sessionFile}.inbox`;
        // What an old child left mid-requeue: the taken file, its staged copy, and the inbox hard-linked to that copy.
        writeFileSync(`${inbox}.taken.1.20`, `${order}\n`);
        writeFileSync(`${inbox}.taken.1.20.requeue`, `${order}\n${info}\n`);
        fs.linkSync(`${inbox}.taken.1.20.requeue`, inbox);
      },
    });
    const archives = readdirSync(`${child.sessionFile}.inbox.d`);
    assert.equal(archives.length, 1);
    assert.match(archives[0], /^legacy-\d+$/);
    const archive = join(`${child.sessionFile}.inbox.d`, archives[0]);
    assert.deepEqual(readdirSync(archive).sort(), [".announced", "child.jsonl.inbox", "child.jsonl.inbox.taken.1.20", "child.jsonl.inbox.taken.1.20.requeue"], "moved, not deleted");
    assert.deepEqual(readdirSync(dirname(child.sessionFile)).filter((name) => name.includes(".inbox.")), ["child.jsonl.inbox.d"]);
    const report = `Found 2 message(s) from before the pi-flock upgrade (ids wo-2, m-1; first lines "Goal: old", "fyi"). They were not run; resend any that still matter. Archived in ${archive}.`;
    assert.deepEqual(child.reports(), [{ v: 2, state: "pre-upgrade", ids: ["wo-2", "m-1"], report }]);
    assert.deepEqual(child.infos.map(({ message }) => message.content), [`[orchestrator info]\n${report}`]);
    child.start("task");
    child.end("Status: done");
    child.tick();
    assert.deepEqual(child.userMessages, [], "nothing runs");
    assert.equal(child.infos.length, 1);
  });



  it("defers the whole batch when a message can't be taken, so a later one never overtakes it", async () => {
    const child = await bootV2Child();
    child.start("task");
    child.end("Status: done");
    child.send({ id: "m-1", kind: "info", text: "one" });
    child.send({ id: "m-2", kind: "info", text: "two" });
    const [first] = queuedFiles(`${child.sessionFile}.inbox.d`);
    const take = failFs("renameSync", (path) => path === first, "EBUSY");
    try {
      child.tick();
      assert.equal(take.failures(), 1);
      assert.deepEqual(child.infos, [], "m-2 waits for m-1");
      child.tick();
    } finally {
      take.restore();
    }
    assert.deepEqual(child.infos.map(({ message }) => message.content), ["[orchestrator info m-1]\none", "[orchestrator info m-2]\ntwo"]);
    assert.deepEqual(readdirSync(`${child.sessionFile}.inbox.d`), []);
  });

  it("retries a message it could not read (EIO) on a later tick, never rejects it, and rejects only invalid content", async () => {
    const child = await bootV2Child();
    child.start("task");
    child.end("Status: done");
    const dir = `${child.sessionFile}.inbox.d`;
    child.send({ id: "m-1", kind: "info", text: "one" });
    writeFileSync(join(dir, `${Date.now() + 1000}-junk.json`), "{not json");
    child.send({ id: "m-2", kind: "info", text: "two" });
    const [first] = queuedFiles(dir);
    const read = failFs("readFileSync", (path) => path === first, "EIO");
    try {
      child.tick();
      assert.deepEqual(child.infos, [], "nothing overtakes the unreadable message");
      child.tick();
    } finally {
      read.restore();
    }
    assert.equal(read.failures(), 1);
    assert.deepEqual(child.infos.map(({ message }) => message.content), ["[orchestrator info m-1]\none", "[orchestrator info m-2]\ntwo"]);
    assert.deepEqual(readdirSync(dir).map((name) => name.replace(/^\d+/, "")), ["-junk.json.rejected"]);
  });

  it("starts no order on a tick whose scan stopped at a read error: the order's cancel may be unread", async () => {
    const child = await bootV2Child();
    child.start("task");
    child.end("Status: done");
    const dir = `${child.sessionFile}.inbox.d`;
    child.send({ id: "wo-2", kind: "order", text: "Goal: two" });
    child.send({ id: "m-1", kind: "info", text: "fyi" });
    child.send({ id: "m-2", kind: "cancel", re: "wo-2", text: "" });
    const cancel = queuedFiles(dir)[2];
    const read = failFs("readFileSync", (path) => path === cancel, "EIO", 2);
    try {
      child.tick();
      assert.deepEqual(child.userMessages, [], "wo-2 does not start");
      assert.deepEqual(child.infos.map(({ message }) => message.content), ["[orchestrator info m-1]\nfyi"], "info read before the error goes out");
      child.tick();
    } finally {
      read.restore();
    }
    assert.deepEqual(child.userMessages, [], "cancelled before it started");
    assert.deepEqual(child.reports().map(({ re, status }) => [re, status]), [["wo-1", undefined], ["wo-1", undefined], ["wo-2", "cancelled"]]);
  });

  it("keeps a cancel whose order sits in the unread part of the scan, so that order never runs (A2-3b)", async () => {
    const child = await bootV2Child();
    child.start("task");
    child.end("Status: done");
    child.reports();
    // A later lead process whose clock stepped back: the cancel sorts before its order.
    child.send({ id: "m-1", kind: "cancel", re: "wo-2", text: "" });
    child.send({ id: "wo-2", kind: "order", text: "Goal: two" });
    const order = queuedFiles(`${child.sessionFile}.inbox.d`)[1];
    const read = failFs("readFileSync", (path) => path === order, "EIO", Infinity);
    try {
      child.tick();
    } finally {
      read.restore();
    }
    assert.ok(read.failures() > 0);
    assert.deepEqual(child.reports(), [], "no unknown-order: the cancel waits");
    child.tick();
    assert.deepEqual(child.userMessages, [], "wo-2 never runs");
    assert.deepEqual(child.reports().map(({ re, status }) => [re, status]), [["wo-2", "cancelled"]]);
    assert.deepEqual(child.queued(), []);
  });

  it("never hands the same order off twice when deleting its taken file fails", async () => {
    const child = await bootV2Child();
    child.start("task");
    child.end("Status: done");
    child.send({ id: "wo-2", kind: "order", text: "Goal: two" });
    const unlink = failFs("unlinkSync", (path) => path.endsWith(".json.taken"), "EBUSY", 2);
    try {
      child.tick();
      child.run("Status: done (two)");
      child.tick();
      child.tick();
    } finally {
      unlink.restore();
    }
    assert.equal(unlink.failures(), 2, "the delete failed and was retried");
    assert.deepEqual(child.userMessages.map(({ text }) => text), ["[orchestrator order wo-2]\nGoal: two"]);
    assert.deepEqual(readdirSync(`${child.sessionFile}.inbox.d`), [], "the retried delete went through");
  });

  it("after a restart, reports a taken-but-not-deleted order as maybe delivered to child and lead instead of re-running it", async () => {
    const child = await bootV2Child({
      beforeStart: (sessionFile) => {
        mkdirSync(`${sessionFile}.inbox.d`);
        writeFileSync(join(`${sessionFile}.inbox.d`, "1-a.json.taken"), JSON.stringify({ v: 2, id: "wo-2", kind: "order", text: "Goal: two" }));
      },
    });
    const report = "1 message(s) were taken before a restart and may have been delivered already; they were not re-run. Check the session's history and reports; resend any that did not run:\n\n1. [orchestrator order wo-2] Goal: two";
    assert.deepEqual(child.infos.map(({ message, options }) => [message.customType, message.content, options]), [["orchestrator_info", `[orchestrator info]\n${report}`, { deliverAs: "nextTurn" }]]);
    assert.deepEqual(child.reports(), [{ v: 2, state: "maybe-delivered", ids: ["wo-2"], report }]);
    child.start("task");
    child.end("Status: done");
    child.tick();
    assert.deepEqual(child.userMessages, [], "not re-run");
    assert.deepEqual(readdirSync(`${child.sessionFile}.inbox.d`), []);
  });

  it("auto-exit children take orders any time and only ack them", async () => {
    const child = await bootV2Child({ autoExit: true });
    child.start("task");
    child.send({ id: "wo-2", kind: "order", text: "more" });
    child.tick();
    assert.deepEqual(child.userMessages, [{ text: "[orchestrator order wo-2]\nmore", deliverAs: "followUp" }]);
    child.end("done");
    assert.deepEqual(child.reports(), [{ v: 2, re: "wo-1", state: "accepted" }, { v: 2, re: "wo-2", state: "accepted" }]);
  });

  it("queues one display-only takeover per open order when the human types in the pane (P-10)", async () => {
    const child = await bootV2Child();
    child.start("task");
    const human = (text: string) => child.input(text, "interactive");
    human("actually, use v3");
    human("and rename it");
    child.end("Status: done");
    human("my own turn after the report");
    assert.deepEqual(child.reports(), [
      { v: 2, re: "wo-1", state: "accepted" },
      { v: 2, re: "wo-1", state: "takeover", report: "User took over during wo-1" },
      { v: 2, re: "wo-1", state: "report", report: "Status: done", aborted: false, fields: { status: "done" } },
    ]);
  });

  it("counts a human answer to a pending question as a takeover and still reports the order (P-10, B3)", async () => {
    const child = await bootV2Child();
    child.start("task");
    void child.ask("Which API?");
    child.end("Asked.");
    child.input("v2", "interactive");
    child.fire("agent_start");
    child.end("Status: done");
    assert.deepEqual(child.reports().map(({ re, state }) => [re, state]), [
      ["wo-1", "accepted"], ["wo-1", "takeover"], ["wo-1", "report"],
    ]);
  });

  it("numbers questions q-N per session, links them to the open order, and continues the counter after a restart (P-6)", async () => {
    const { deliverQuestions } = await import("../pi-extension/subagents/reports.ts");
    const child = await bootV2Child();
    child.start("task");
    const out = await child.ask("v1 or v2?");
    assert.match(out.content[0].text, /^Question q-1 sent to the orchestrator\./);
    assert.deepEqual(out.details, { id: "q-1", re: "wo-1", audience: "orchestrator", question: "v1 or v2?" });
    await child.tools.get("ask_question").execute("q", { question: "Ship it?", audience: "user" }, undefined, undefined, {});
    const asked: any[] = [];
    deliverQuestions(child.sessionFile, (q) => asked.push(q));
    assert.deepEqual(asked, [
      { v: 2, id: "q-1", re: "wo-1", audience: "orchestrator", name: "svc", agent: "", question: "v1 or v2?" },
      { v: 2, id: "q-2", re: "wo-1", audience: "user", name: "svc", agent: "", question: "Ship it?" },
    ]);
    // A restarted child reads the counter from `${session}.questions.json`.
    assert.equal(nextQuestionId(child.sessionFile), "q-3");
    writeFileSync(`${child.sessionFile}.questions.json`, "{broken");
    assert.equal(nextQuestionId(child.sessionFile), "q-1", "a corrupt counter file restarts at q-1");
    // Choices travel in the payload: trimmed, blank labels dropped, max 6.
    const options = [{ label: " dev ", description: " fast " }, { label: " " }, ...["a", "b", "c", "d", "e", "f"].map((label) => ({ label }))];
    await child.tools.get("ask_question").execute("q", { question: "Where?", audience: "user", options, multiSelect: true }, undefined, undefined, {});
    await child.tools.get("ask_question").execute("q", { question: "Free?", audience: "user", options: [], multiSelect: true }, undefined, undefined, {});
    asked.length = 0;
    deliverQuestions(child.sessionFile, (q) => asked.push(q));
    assert.deepEqual(asked[0].options, [{ label: "dev", description: "fast" }, ...["a", "b", "c", "d", "e"].map((label) => ({ label }))]);
    assert.equal(asked[0].multiSelect, true);
    assert.ok(!("options" in asked[1]) && !("multiSelect" in asked[1]), "no options, no multiSelect");
  });

  it("stays on question until every pending question is answered by id (P-6)", async () => {
    const child = await bootV2Child();
    child.start("task");
    await child.ask("first?");
    await child.ask("second?");
    child.end("Asked twice.");
    child.send({ id: "m-1", kind: "answer", re: "q-1", text: "one" });
    child.tick();
    assert.equal(child.userMessages[0].text, "[orchestrator answer re q-1]\none");
    child.run("Still need q-2.");
    assert.deepEqual(child.reports().filter((r) => r.state === "report"), [], "q-2 still pending: no report yet");
    child.send({ id: "m-2", kind: "answer", re: "q-2", text: "two" });
    child.tick();
    child.run("Status: done");
    assert.deepEqual(child.reports().filter((r) => r.state === "report").map(({ re, fields }) => [re, fields]), [["wo-1", { status: "done" }]]);
  });

  it("clears pending questions by id, or all of them for an untagged answer or other input (P-6)", async () => {
    const pending = new Set(["q-1", "q-2", "q-3"]);
    assert.deepEqual([...remainingQuestions("[orchestrator answer re q-2]\nx", true, pending)], ["q-1", "q-3"]);
    assert.deepEqual([...remainingQuestions("[orchestrator answer re q-1]\nx\n\n[orchestrator answer re q-3]\ny", true, pending)], ["q-2"]);
    assert.deepEqual([...remainingQuestions("[orchestrator answer]\nx", true, pending)], []);
    assert.deepEqual([...remainingQuestions("[orchestrator answer re wo-1]\nx", true, pending)], [], "re naming an order answers everything");
    assert.deepEqual([...remainingQuestions("[orchestrator order wo-2]\nx", true, pending)], []);
    assert.deepEqual([...remainingQuestions("[orchestrator answer re q-2]\nx", false, pending)], [], "human input answers everything");
  });

  it("parses report fields from the repo format (P-7)", async () => {
    assert.deepEqual(parseReportFields([
      "Status: done",
      "Changes: x.ts",
      "Contract changes: none",
      "Verification: npm test",
      "Branch/commit: pi-intent/proto-qr-b87a2e76 @ 1a2b3c4d",
      "Open questions: n/a",
    ].join("\n")), { status: "done", verification: "npm test", branch: "pi-intent/proto-qr-b87a2e76", commit: "1a2b3c4d" });
    // "none." or "n/a (…)" followed by more words still means none (live smoke test).
    assert.deepEqual(parseReportFields([
      "Status: done",
      "Branch/commit: n/a (read-only)",
      "Open questions: none. If you want an actual summary, send a valid name.",
    ].join("\n")), { status: "done" });
    // Bold labels, bullets, multi-line values up to the next label.
    assert.deepEqual(parseReportFields([
      "Summary first.",
      "",
      "- **Status:** Partial",
      "- **Contract changes**:",
      "  - `GET /v2/odds` adds `market`",
      "  - event `odds.updated` v3",
      "- **Verification:** ok",
      "* **Branch/commit:** `feature/ABC-1`, uncommitted",
      "> **Open questions:** Should v1 stay?",
      "  Who owns the topic?",
      "",
      "Thanks!",
    ].join("\n")), {
      status: "partial",
      contractChanges: "- `GET /v2/odds` adds `market`\n  - event `odds.updated` v3",
      verification: "ok",
      branch: "feature/ABC-1",
      openQuestions: "Should v1 stay?\n  Who owns the topic?",
    });
    assert.deepEqual(parseReportFields("**Status: blocked**\nBranch/commit: commit abc1234 on main\nOpen questions: **None**"), { status: "blocked", branch: "main", commit: "abc1234" });
    for (const [value, ref] of [
      // The strict `<branch>@<sha>` form the profiles ask for (A2-28).
      ["pi-intent/foo-1234abcd@df59bfd", { branch: "pi-intent/foo-1234abcd", commit: "df59bfd" }],
      ["`main@4d289e4c0ffee`", { branch: "main", commit: "4d289e4c0ffee" }],
      ["feature/x@abc1234 (rebased on main)", { branch: "feature/x", commit: "abc1234" }],
      ["none", {}],
      // Free text from older children falls back to the positional guess, still wrong here.
      ["based on review", { branch: "review" }],
      ["commit abc1234 on main", { branch: "main", commit: "abc1234" }],
      ["feature/x @ abc1234", { branch: "feature/x", commit: "abc1234" }],
      ["abc1234 on main (uncommitted)", { branch: "main", commit: "abc1234" }],
      ["main, uncommitted", { branch: "main" }],
      ["pi-intent/foo-1234abcd, rebased on main 4d289e4, head df59bfd", { branch: "pi-intent/foo-1234abcd", commit: "df59bfd" }],
      ["HEAD 844c5f8, no new commits", { commit: "844c5f8" }],
      ["uncommitted (nothing changed)", {}],
      ["uncommitted", {}],
    ] as const) {
      assert.deepEqual(parseReportFields(`Status: done\nBranch/commit: ${value}`), { status: "done", ...ref }, value);
    }
    assert.deepEqual(parseReportFields("```\nStatus: done | blocked | partial\nContract changes: none\n```"), { status: "done" });
    assert.deepEqual(parseReportFields("All good, nothing to add."), { status: "unknown" });
    assert.deepEqual(parseReportFields("Status: done-ish"), { status: "unknown" });
  });

  it("adds parsed fields to the terminal report and drives the done phase from fields.status (P-7)", async () => {
    const child = await bootV2Child();
    child.start("task");
    child.end("**Status:** done\nContract changes: `POST /x` now returns 201\nBranch/commit: feat/a@abcdef1\nOpen questions: none");
    assert.deepEqual(child.reports().at(-1).fields, { status: "done", contractChanges: "`POST /x` now returns 201", branch: "feat/a", commit: "abcdef1" });
    child.send({ id: "wo-2", kind: "order", text: "two" });
    child.tick();
    child.start(child.userMessages[0].text);
    child.end("Oops", "error");
    assert.deepEqual(child.reports().at(-1).fields, { status: "failed" }, "a provider error with no Status line reads failed");
  });
});

describe("protocol v2 inbox claims (A2-3)", () => {
  it("claims nothing new while a message waits to go back to its place, so nothing overtakes it", () => {
    const dir = createTestDir("pi-inbox-rollback-");
    try {
      const sessionFile = join(dir, "child.jsonl");
      openInbox(sessionFile);
      queueInboxMessage(sessionFile, { v: 2, id: "m-1", kind: "info", text: "one" });
      const back = failFs("renameSync", (path) => path.endsWith(".json.taken"), "EBUSY", 2);
      const sent: string[] = [];
      const send = (messages: any[]) => { sent.push(...messages.map((message) => message.id)); };
      try {
        drainInbox(sessionFile, () => { throw new Error("send failed"); });
        queueInboxMessage(sessionFile, { v: 2, id: "m-2", kind: "info", text: "two" });
        assert.deepEqual(drainInbox(sessionFile, send), [], "m-1 is not back yet: m-2 waits");
      } finally {
        back.restore();
      }
      assert.equal(back.failures(), 2);
      drainInbox(sessionFile, send);
      assert.deepEqual(sent, ["m-1", "m-2"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("claims only what this tick acts on: after a crash before the handoff, the untouched backlog is not reported as maybe delivered", () => {
    const dir = createTestDir("pi-inbox-claim-");
    try {
      const sessionFile = join(dir, "child.jsonl");
      const restarted = join(dir, "restarted.jsonl");
      openInbox(sessionFile);
      queueInboxMessage(sessionFile, { v: 2, id: "wo-2", kind: "order", text: "Goal: two" });
      queueInboxMessage(sessionFile, { v: 2, id: "m-1", kind: "info", text: "fyi" });
      // A running child takes the info, not the queued order; the disk as it is at the handoff is what a crash leaves.
      drainInbox(sessionFile, () => { fs.cpSync(`${sessionFile}.inbox.d`, `${restarted}.inbox.d`, { recursive: true }); }, (messages) => pickInbox(messages, false));
      const surfaced: string[] = [];
      openInbox(restarted, (note) => surfaced.push(...note.ids));
      assert.deepEqual(surfaced, ["m-1"]);
      assert.deepEqual(queuedInbox(restarted).map((message) => message.id), ["wo-2"], "still queued, runs normally");
      assert.deepEqual(queuedInbox(sessionFile).map((message) => message.id), ["wo-2"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("protocol v2 inbox claim order and pre-upgrade notes (A2-3b)", () => {
  it("claims a cancel's order before the cancel: a stop between the claims never leaves the order to run", () => {
    const dir = createTestDir("pi-inbox-cancel-claim-");
    try {
      const sessionFile = join(dir, "child.jsonl");
      const restarted = join(dir, "restarted.jsonl");
      openInbox(sessionFile);
      queueInboxMessage(sessionFile, { v: 2, id: "m-1", kind: "cancel", re: "wo-2", text: "" });
      queueInboxMessage(sessionFile, { v: 2, id: "wo-2", kind: "order", text: "Goal: two" });
      // The disk as a stop right after the first claim leaves it.
      const real = fs.renameSync;
      let claims = 0;
      (fs as any).renameSync = (from: any, to: any) => {
        if (String(to).endsWith(".json.taken") && claims++ === 1) fs.cpSync(`${sessionFile}.inbox.d`, `${restarted}.inbox.d`, { recursive: true });
        return real(from, to);
      };
      syncBuiltinESMExports();
      try {
        drainInbox(sessionFile, () => {}, (messages) => pickInbox(messages, true));
      } finally {
        (fs as any).renameSync = real;
        syncBuiltinESMExports();
      }
      assert.equal(claims, 2);
      const surfaced: string[] = [];
      openInbox(restarted, (note) => surfaced.push(...note.ids));
      assert.deepEqual(surfaced, ["wo-2"], "the order was taken: noted, not run");
      assert.deepEqual(queuedInbox(restarted).map((message) => message.id), ["m-1"], "only the cancel is left to run");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("notes a pre-upgrade archive again at the next start until its note went out", () => {
    const dir = createTestDir("pi-inbox-cutover-");
    try {
      const sessionFile = join(dir, "child.jsonl");
      writeFileSync(`${sessionFile}.inbox`, `${JSON.stringify({ v: 2, id: "wo-2", kind: "order", text: "two" })}\n`);
      try {
        openInbox(sessionFile, () => { throw new Error("report failed"); });
      } catch {} // The caller (session_start) swallows it too.
      const [name] = readdirSync(`${sessionFile}.inbox.d`);
      assert.match(name, /^legacy-\d+$/, "moved before the note failed");
      const notes: string[] = [];
      openInbox(sessionFile, (note) => notes.push(note.report));
      assert.equal(notes.length, 1, "the failed note is retried");
      assert.ok(notes[0].endsWith(`Archived in ${join(`${sessionFile}.inbox.d`, name)}.`), notes[0]);
      openInbox(sessionFile, (note) => notes.push(note.report));
      assert.equal(notes.length, 1, "noted once it went out");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names a file whose move into the archive failed at its actual path", () => {
    const dir = createTestDir("pi-inbox-unmoved-");
    try {
      const sessionFile = join(dir, "child.jsonl");
      writeFileSync(`${sessionFile}.inbox`, `${JSON.stringify({ v: 2, id: "wo-2", kind: "order", text: "two" })}\n`);
      writeFileSync(`${sessionFile}.inbox.taken.1.20`, `${JSON.stringify({ v: 2, id: "wo-3", kind: "order", text: "three" })}\n`);
      const move = failFs("renameSync", (path) => path === `${sessionFile}.inbox.taken.1.20`, "EBUSY");
      const notes: string[] = [];
      try {
        openInbox(sessionFile, (note) => notes.push(note.report));
      } finally {
        move.restore();
      }
      const [name] = readdirSync(`${sessionFile}.inbox.d`);
      assert.equal(notes.length, 1);
      assert.match(notes[0], /\(ids wo-2, wo-3;/);
      assert.ok(notes[0].endsWith(`Archived in ${join(`${sessionFile}.inbox.d`, name)}. Not moved (still at ${sessionFile}.inbox.taken.1.20).`), notes[0]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lists a pre-upgrade archive whose read failed at start or close once it can be read", () => {
    const dir = createTestDir("pi-inbox-archive-eio-");
    try {
      const sessionFile = join(dir, "repo.jsonl");
      writeFileSync(`${sessionFile}.inbox`, `${JSON.stringify({ v: 2, id: "wo-9", kind: "order", text: "old" })}\n`);
      const eio = () => failFs("readFileSync", (path) => path.endsWith("repo.jsonl.inbox"), "EIO", Infinity);
      const notes: string[] = [];
      let read = eio();
      try {
        openInbox(sessionFile, (note) => notes.push(note.report));
      } finally {
        read.restore();
      }
      assert.deepEqual(notes, [], "nothing read, nothing noted");
      const running = { name: "repo", agent: "repo", sessionFile, persistent: true };
      const quiet = { message: { customType: "subagent_result", content: "closed", display: true, details: { closed: true } }, options: { triggerTurn: false } };
      read = eio();
      let note;
      try {
        note = closeNote(running, quiet, 1);
      } finally {
        read.restore();
      }
      assert.match(note.message.content, /Part of its inbox could not be read: \S*legacy-\d+: EIO\./);
      assert.doesNotMatch(note.message.content, /Pre-upgrade messages/);
      note = closeNote(running, quiet, 2);
      assert.match(note.message.content, /Pre-upgrade messages, not run \(archived\):\n- \S*legacy-\d+\.listed: 1 message\(s\) \(wo-9\)/);
      // Not .listed yet at the failed close: startup notes it too.
      rmSync(`${sessionFile}.inbox.d`, { recursive: true });
      writeFileSync(`${sessionFile}.inbox`, `${JSON.stringify({ v: 2, id: "wo-9", kind: "order", text: "old" })}\n`);
      read = eio();
      try {
        openInbox(sessionFile, (note) => notes.push(note.report));
      } finally {
        read.restore();
      }
      openInbox(sessionFile, (note) => notes.push(note.report));
      assert.equal(notes.length, 1);
      assert.match(notes[0], /\(ids wo-9;/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("protocol v2 inbox under concurrent writers (A1-03)", () => {
  it("delivers 200 messages from 2 writer processes exactly once, in per-writer order, while the child drains", async () => {
    const dir = createTestDir("pi-inbox-race-");
    try {
      const sessionFile = join(dir, "child.jsonl");
      openInbox(sessionFile);
      const orders = new URL("../pi-extension/subagents/orders.ts", import.meta.url).href;
      const writer = (name: string) => promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
        const { steerSubagent } = await import(${JSON.stringify(orders)});
        const running = { name: "svc", surface: "%none", sessionFile: ${JSON.stringify(sessionFile)} };
        for (let i = 0; i < 100; i++) {
          const sent = steerSubagent(running, "${name}-" + i, { id: "${name}-" + i, kind: "info" });
          if (!sent.ok) throw new Error(sent.error);
        }`]);
      const received: string[] = [];
      const drain = () => drainInbox(sessionFile, (messages) => { received.push(...messages.map((message) => message.text)); });
      let done = false;
      const writers = Promise.all([writer("a"), writer("b")]).finally(() => { done = true; });
      while (!done) {
        drain();
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      await writers;
      drain();
      assert.equal(received.length, 200);
      assert.equal(new Set(received).size, 200, "each message exactly once");
      for (const name of ["a", "b"]) {
        assert.deepEqual(received.filter((text) => text.startsWith(`${name}-`)), Array.from({ length: 100 }, (_, i) => `${name}-${i}`));
      }
      assert.deepEqual(readdirSync(`${sessionFile}.inbox.d`), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("protocol v2 parent order tracking (P-1, P-2)", () => {
  const runningMap = runningSubagents as Map<string, any>;
  const makeChild = (dir: string, overrides: Record<string, unknown> = {}) => ({
    id: "c1", name: "api", task: "", surface: "pane-7", startTime: 0, interactive: true, persistent: true,
    sessionFile: join(dir, "api.jsonl"), registryDir: join(dir, "artifacts"),
    statusState: createStatusState({ startTimeMs: 0 }),
    ...overrides,
  });

  it("assigns per-child wo-N / m-N ids that survive a reload", async () => {
    const { registerName } = await import("../pi-extension/subagents/session.ts");
    const dir = createTestDir("pi-v2-ids-");
    try {
      const child = makeChild(dir);
      registerName(child.registryDir, "api", { sessionFile: child.sessionFile, sessionId: null, lastOrder: 1 });
      runningMap.clear();
      runningMap.set("c1", child);
      const order = handleSubagentSteer({ name: "api", message: "Goal: x" });
      assert.match(order.content[0].text, /^Order wo-2 queued for "api"\./);
      assert.match(handleSubagentSteer({ name: "api", message: "fyi", kind: "info" }).content[0].text, /^Info m-1 queued for "api"\./);
      assert.match(handleSubagentSteer({ name: "api", message: "v2", kind: "answer", re: "wo-2" }).content[0].text, /^Answer m-2 re wo-2 queued/);
      assert.match(handleSubagentSteer({ name: "api", message: "", kind: "cancel" }).content[0].text, /`re` is required/);
      const lines = queuedInbox(child.sessionFile);
      assert.deepEqual(lines, [
        { v: 2, id: "wo-2", kind: "order", text: "Goal: x" },
        { v: 2, id: "m-1", kind: "info", text: "fyi" },
        { v: 2, id: "m-2", kind: "answer", re: "wo-2", text: "v2" },
      ]);

      // Reload: fresh module state, same registry and orders file.
      runningMap.clear();
      const reloaded = makeChild(dir);
      runningMap.set("c1", reloaded);
      assert.match(handleSubagentSteer({ name: "api", message: "again" }).content[0].text, /^Order wo-3 /);
      assert.match(handleSubagentSteer({ name: "api", message: "x", kind: "cancel", re: "wo-3" }).content[0].text, /^Cancel m-3 for wo-3 /);
      assert.deepEqual(Object.entries(orderStates(makeChild(dir))), [["wo-2", "queued"], ["wo-3", "queued"]]);
    } finally {
      runningMap.clear();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("A2-8: a message whose id can't be saved is not sent, and the id is not handed out twice", () => {
    const dir = createTestDir("pi-v2-idsave-");
    try {
      const child = makeChild(dir);
      registerName(child.registryDir, "api", { sessionFile: child.sessionFile, sessionId: null, lastOrder: 1 });
      runningMap.clear();
      runningMap.set("c1", child);
      const fail = failFs("renameSync", (path) => path.includes("subagent-registry.json.tmp"), "ENOSPC");
      let failed: any;
      try {
        failed = handleSubagentSteer({ name: "api", message: "Goal: x" });
      } finally {
        fail.restore();
      }
      assert.equal(fail.failures(), 1);
      assert.match(failed.details.error, /^Message not sent to "api": could not save its id in .* \(ENOSPC\)\. Retry\.$/);
      assert.deepEqual(queuedInbox(child.sessionFile), [], "nothing sent");
      assert.deepEqual(Object.entries(orderStates(child)), [], "no order tracked");
      assert.deepEqual(readdirSync(child.registryDir).filter((name) => name.includes(".tmp")), [], "no temp file left");
      assert.match(handleSubagentSteer({ name: "api", message: "Goal: x" }).content[0].text, /^Order wo-2 queued/);
      assert.match(handleSubagentSteer({ name: "api", message: "Goal: y" }).content[0].text, /^Order wo-3 queued/);
    } finally {
      runningMap.clear();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("A2-8 review: a registry-backed child without an entry gets no id (no second wo-1)", () => {
    const dir = createTestDir("pi-v2-noentry-");
    try {
      const child = makeChild(dir);
      registerName(child.registryDir, "other", { sessionFile: join(dir, "other.jsonl"), sessionId: null });
      runningMap.clear();
      runningMap.set("c1", child);
      const result = handleSubagentSteer({ name: "api", message: "Goal: x" });
      assert.match(result.details.error, /^Message not sent to "api": .*no entry for "api" in the name registry/);
      assert.deepEqual(queuedInbox(child.sessionFile), [], "nothing sent");
    } finally {
      runningMap.clear();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applies acks silently and sends terminal reports tagged with their order", async () => {
    const { queueReport } = await import("../pi-extension/subagents/reports.ts");
    const dir = createTestDir("pi-v2-acks-");
    const { api, sentMessages, startSession } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    startSession();
    try {
      const child = makeChild(dir);
      setOrderState(child, "wo-1", "queued");
      setOrderState(child, "wo-2", "queued");
      setOrderState(child, "wo-3", "queued");
      queueReport(child.sessionFile, { v: 2, re: "wo-1", state: "accepted" });
      deliverPendingReport(child);
      assert.deepEqual(sentMessages, [], "acks never message the orchestrator");
      assert.equal(openOrdersLabel(child), "wo-1 +2 queued");

      queueReport(child.sessionFile, { v: 2, re: "wo-1", state: "report", report: "Status: done", aborted: false });
      queueReport(child.sessionFile, { v: 2, re: "wo-2", state: "report", status: "cancelled", report: "Cancelled.", aborted: false });
      queueReport(child.sessionFile, { v: 2, state: "report", report: "no order", aborted: false });
      deliverPendingReport(child);
      assert.deepEqual(sentMessages.map(({ message }) => message.content), [
        `Sub-agent "api" reports on wo-1:\n\nStatus: done`,
        `Sub-agent "api" reports on wo-2 (cancelled):\n\nCancelled.`,
        `Sub-agent "api" reports:\n\nno order`,
      ]);
      assert.deepEqual(sentMessages.map(({ message }) => [message.customType, message.details.re, message.details.status]), [
        ["subagent_report", "wo-1", undefined], ["subagent_report", "wo-2", "cancelled"], ["subagent_report", undefined, undefined],
      ]);
      assert.deepEqual(sentMessages[0].options, { triggerTurn: true, deliverAs: "steer" });
      assert.deepEqual(orderStates(makeChild(dir)), { "wo-1": "reported", "wo-2": "cancelled", "wo-3": "queued" });
      assert.equal(openOrdersLabel(child), "+1 queued");
      assert.match(renderFlockPanelLines([child], 120).join("\n"), /api.*\+1 queued/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("A2-4: a busy lead gets a report or question once it is idle, one turn at a time; the order closes and the file goes only once it is in the lead session", async () => {
    const { queueReport, queueQuestion } = await import("../pi-extension/subagents/reports.ts");
    const dir = createTestDir("pi-v2-handoff-");
    const { api, sentMessages, startSession, lead } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    startSession();
    const inSession = () => lead.entries.map((entry) => entry.customType);
    try {
      const child = makeChild(dir);
      setOrderState(child, "wo-1", "accepted");
      lead.start();
      queueReport(child.sessionFile, { v: 2, re: "wo-1", state: "report", report: "Status: done", aborted: false });
      queueQuestion(child.sessionFile, { v: 2, id: "q-2", re: "wo-1", audience: "orchestrator", name: "api", agent: "repo", question: "Port?" });
      deliverPendingReport(child);
      deliverPendingQuestion(child);
      deliverPendingReport(child);
      deliverPendingQuestion(child);
      assert.equal(sentMessages.length, 0, "nothing that starts a turn goes to a busy lead");
      assert.equal(openOrdersLabel(child), "wo-1", "not closed before the lead has it");
      assert.equal(queuedFiles(`${child.sessionFile}.reports`).length + queuedFiles(`${child.sessionFile}.ask.d`).length, 2, "files kept");
      // Meanwhile a close note does not call wo-1 unreported: its report is on the way.
      const quiet = userClosedNote(child, { name: "api", task: "", summary: "", exitCode: 0, elapsed: 5 });
      assert.equal(closeNote(child, quiet, 7), quiet);

      lead.abort(); // Esc in the lead: Pi clears its queue, then the run settles and the lead is idle.
      assert.equal(sentMessages.length, 1, "one turn at a time");
      assert.deepEqual(inSession(), ["subagent_report"]);
      deliverPendingReport(child); // the next watcher tick
      deliverPendingQuestion(child);
      assert.equal(sentMessages.length, 2);
      assert.deepEqual(inSession(), ["subagent_report", "subagent_question"]);
      deliverPendingReport(child);
      deliverPendingQuestion(child);
      assert.equal(sentMessages.length, 2);
      assert.equal(childOrders(makeChild(dir)).get("wo-1")?.state, "reported");
      assert.equal(child.lastReport.re, "wo-1");
      assert.equal(queuedFiles(`${child.sessionFile}.reports`).length + queuedFiles(`${child.sessionFile}.ask.d`).length, 0);

      // A lead that stopped after Pi had the report, before the file went: it takes effect, not sent twice.
      setOrderState(child, "wo-3", "accepted");
      queueReport(child.sessionFile, { v: 2, re: "wo-3", state: "report", report: "Status: done", aborted: false });
      const [file] = queuedFiles(`${child.sessionFile}.reports`);
      lead.entries.push({ type: "custom_message", customType: "subagent_report", details: { re: "wo-3", envelope: file.split("/").at(-1) } });
      deliverPendingReport(child);
      assert.equal(sentMessages.length, 2);
      assert.equal(childOrders(makeChild(dir)).get("wo-3")?.state, "reported");
      assert.deepEqual(queuedFiles(`${child.sessionFile}.reports`), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("A2-4 review: a report queued between Esc and the settle reaches the lead once", async () => {
    const { queueReport } = await import("../pi-extension/subagents/reports.ts");
    const dir = createTestDir("pi-v2-esc-window-");
    const { api, sentMessages, startSession, lead } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    startSession();
    try {
      const child = makeChild(dir);
      setOrderState(child, "wo-1", "accepted");
      lead.start();
      lead.escape(); // Esc cleared the queue; the run is still ending.
      queueReport(child.sessionFile, { v: 2, re: "wo-1", state: "report", report: "Status: done", aborted: false });
      deliverPendingReport(child);
      lead.settle(true); // A steer sent now would stay queued for the lead's next run.
      deliverPendingReport(child);
      assert.deepEqual(lead.entries.map((entry) => [entry.customType, entry.details.re]), [["subagent_report", "wo-1"]], "once");
      assert.equal(sentMessages.length, 1);
      assert.equal(childOrders(makeChild(dir)).get("wo-1")?.state, "reported");
      assert.deepEqual(queuedFiles(`${child.sessionFile}.reports`), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("A2-6 review 2: an auto-exit child's result card survives Esc in a busy lead and a lead restart", async () => {
    const dir = createTestDir("pi-v2-result-card-");
    const { api, startSession, lead } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    startSession();
    const cards = () => lead.entries.filter((entry) => entry.customType === "subagent_result").map((entry) => entry.content);
    try {
      const scout = makeChild(dir, { name: "scout", agent: "scout", persistent: false });
      const exit = { name: "scout", task: "", summary: "Found 3 call sites", exitCode: 0, elapsed: 9, sessionFile: scout.sessionFile };
      lead.start();
      sendFinal(scout.sessionFile, completionMessage(scout, exit));
      assert.equal(queuedFiles(`${scout.sessionFile}.reports`).length, 1, "saved before it is sent");
      lead.abort(); // Esc, then the run settles: the card goes now.
      deliverPendingReport(scout);
      assert.equal(cards().length, 1);
      assert.match(cards()[0], /Found 3 call sites/);
      assert.deepEqual(queuedFiles(`${scout.sessionFile}.reports`), [], "gone once the lead has it");

      // Lost, then the lead restarts: the saved card is delivered from the child's queue.
      lead.failRuns(Infinity);
      sendFinal(scout.sessionFile, completionMessage(scout, { ...exit, summary: "Second run" }));
      lead.failRuns(0);
      startSession();
      deliverPendingReport(scout);
      assert.deepEqual(cards().map((card) => /Second run/.test(card)), [false, true]);
      assert.deepEqual(queuedFiles(`${scout.sessionFile}.reports`), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("A2-4 review 3: a poll while another extension's settle handler runs doesn't send the held report again", async () => {
    const { queueReport } = await import("../pi-extension/subagents/reports.ts");
    const dir = createTestDir("pi-v2-async-settle-");
    const { api, sentMessages, startSession, lead } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    startSession();
    try {
      const child = makeChild(dir);
      setOrderState(child, "wo-1", "accepted");
      lead.start();
      queueReport(child.sessionFile, { v: 2, re: "wo-1", state: "report", report: "Status: done", aborted: false });
      deliverPendingReport(child);
      const finish = lead.settleAsync(); // our handler sends it; Pi holds it until every handler is done
      deliverPendingReport(child); // watcher ticks while the lead looks idle
      deliverPendingReport(child);
      finish();
      deliverPendingReport(child);
      assert.deepEqual(lead.entries.map((entry) => entry.details.re), ["wo-1"], "once");
      assert.equal(sentMessages.length, 1);
      assert.deepEqual(queuedFiles(`${child.sessionFile}.reports`), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("RG-1b rv-9: a settled question confirmed during agent_settled doesn't let the child's close note pass its deferred report", async () => {
    const { queueReport, queueQuestion } = await import("../pi-extension/subagents/reports.ts");
    const dir = createTestDir("pi-v2-settle-order-");
    const { api, startSession, lead } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    startSession();
    try {
      const child = makeChild(dir);
      runningMap.set("c1", child);
      setOrderState(child, "wo-1", "accepted");
      lead.start();
      queueReport(child.sessionFile, { v: 2, re: "wo-1", state: "report", report: "Status: partial", aborted: false });
      deliverPendingReport(child);
      queueQuestion(child.sessionFile, { v: 2, id: "q-1", re: "wo-1", audience: "orchestrator", name: "api", agent: "repo", question: "Port?" });
      deliverPendingQuestion(child);
      sendFinal(child.sessionFile, userClosedNote(child, { name: "api", task: "", summary: "", exitCode: 0, elapsed: 1 })!);
      child.questions.delete("q-1"); // answered (dashboard a) before it reached the lead: it goes as a quiet record
      const finish = lead.settleAsync(); // the report is sent and deferred; the quiet record is in at once
      finish();
      deliverPendingReport(child);
      assert.deepEqual(lead.entries.map((entry) => entry.customType), ["subagent_question", "subagent_report", "subagent_result"], "the close note after the report");
    } finally {
      runningMap.clear();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("A2-4 review 2: a late report of an earlier launch keeps the orders a reopen added", async () => {
    const { queueReport } = await import("../pi-extension/subagents/reports.ts");
    const dir = createTestDir("pi-v2-late-ledger-");
    const { api, startSession, lead } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    startSession();
    try {
      const old = makeChild(dir);
      setOrderState(old, "wo-2", "accepted");
      lead.start();
      queueReport(old.sessionFile, { v: 2, re: "wo-2", state: "report", report: "Status: done", aborted: false });
      deliverPendingReport(old); // waits for the busy lead
      const reopened = makeChild(dir);
      setOrderState(reopened, "wo-3", "queued", "Goal: next");
      lead.settle();
      deliverPendingReport(old); // confirmed: the old launch's record closes wo-2
      assert.deepEqual(orderStates(makeChild(dir)), { "wo-2": "reported", "wo-3": "queued" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("A2-4 review: an idle send whose run fails to start is sent again, one turn at a time, at most 3 times", async () => {
    const { queueReport, queueQuestion } = await import("../pi-extension/subagents/reports.ts");
    const dir = createTestDir("pi-v2-retry-");
    const { api, sentMessages, startSession, lead } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    startSession();
    const notes: string[] = [];
    lead.ctx.ui.notify = (text: string) => { notes.push(text); };
    const inSession = () => lead.entries.map((entry) => entry.details.id ?? entry.details.re);
    // A send no run takes up is lost after 30 s with the lead idle.
    let clock = Date.now();
    const now = mock.method(Date, "now", () => clock);
    const later = () => { clock += 30_000; };
    try {
      const child = makeChild(dir);
      for (const id of ["wo-1", "wo-2", "wo-3"]) setOrderState(child, id, "accepted");
      lead.failRuns(1);
      queueReport(child.sessionFile, { v: 2, re: "wo-1", state: "report", report: "Status: done", aborted: false });
      deliverPendingReport(child);
      assert.deepEqual([sentMessages.length, inSession()], [1, []], "its run failed to start");
      deliverPendingReport(child);
      assert.equal(sentMessages.length, 1, "not yet: it may still be taken up");
      later();
      deliverPendingReport(child);
      assert.deepEqual([sentMessages.length, inSession()], [2, ["wo-1"]]);
      assert.equal(childOrders(makeChild(dir)).get("wo-1")?.state, "reported");

      // The run a report starts keeps the lead busy: the question waits for it to settle.
      lead.holdRuns();
      queueReport(child.sessionFile, { v: 2, re: "wo-2", state: "report", report: "Status: done", aborted: false });
      queueQuestion(child.sessionFile, { v: 2, id: "q-1", re: "wo-3", audience: "orchestrator", name: "api", agent: "repo", question: "Port?" });
      deliverPendingReport(child);
      deliverPendingQuestion(child);
      deliverPendingQuestion(child);
      assert.deepEqual([sentMessages.length, inSession()], [3, ["wo-1", "wo-2"]]);
      lead.settle();
      assert.deepEqual([sentMessages.length, inSession()], [4, ["wo-1", "wo-2", "q-1"]]);
      lead.settle();

      // Lost every time: three sends, one warning, and the file stays for the next lead session.
      lead.failRuns(Infinity);
      queueReport(child.sessionFile, { v: 2, re: "wo-3", state: "report", report: "Status: done", aborted: false });
      for (let tick = 0; tick < 5; tick++) {
        deliverPendingReport(child);
        later();
      }
      assert.equal(sentMessages.length, 7);
      assert.equal(notes.length, 1);
      assert.match(notes[0], /not in this session after 3 sends; it stays in .*\.reports\/.*\.json and is sent again after \/reload\.$/);
      assert.equal(queuedFiles(`${child.sessionFile}.reports`).length, 1);
      assert.equal(childOrders(makeChild(dir)).get("wo-3")?.state, "accepted");
    } finally {
      now.mock.restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("A2-6: lead start delivers what a child that ended while the lead was away queued, and closes its open work", async () => {
    const { queueReport, queueQuestion } = await import("../pi-extension/subagents/reports.ts");
    const { writeSubagentLoadout } = await import("../pi-extension/subagents/session.ts");
    const dir = createTestDir("pi-v2-ended-");
    const sessionDir = join(dir, "sessions");
    const registryDir = join(sessionDir, "artifacts", "lead");
    const register = (name: string) => {
      const sessionFile = join(dir, `${name}.jsonl`);
      writeFileSync(sessionFile, JSON.stringify({ type: "session", id: `${name}-session` }) + "\n");
      writeSubagentLoadout(sessionFile, { agent: "repo", toolAllowlist: null, model: null, thinking: null, systemPromptMode: null, identity: null, spawnable: null, autoExit: false, cwd: join(dir, name), agentDir: null });
      registerName(registryDir, name, { sessionFile, sessionId: `${name}-session`, lastOrder: 4, tmuxSocket: "/tmp/flock-test.sock" });
      return makeChild(dir, { name, sessionFile });
    };
    // web still has a pane in another window: not this lead's to reconcile.
    writeFileSync(join(dir, "panes"), JSON.stringify({ owner: "lead", id: "w1", name: "web", sessionFile: join(dir, "web.jsonl") }) + "\n");
    const tmux = fakeTmux({ pane: null, script: () => `[ "$1 $2 $3" = "-S /tmp/flock-test.sock list-panes" ] && cat '${join(dir, "panes")}'\nexit 0` });
    const { api, sentMessages, fire, lead } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    runningMap.clear();
    try {
      const ended = register("api");
      const web = register("web");
      for (const id of ["wo-2", "wo-3"]) setOrderState(ended, id, "accepted");
      setOrderState(ended, "wo-4", "queued");
      queueInboxMessage(ended.sessionFile, { v: 2, id: "wo-4", kind: "order", text: "Goal: later" });
      queueQuestion(ended.sessionFile, { v: 2, id: "q-1", re: "wo-3", audience: "orchestrator", name: "api", agent: "repo", question: "Port?" });
      queueReport(ended.sessionFile, { v: 2, re: "wo-2", state: "report", report: "Status: done", aborted: false });
      queueReport(web.sessionFile, { v: 2, re: "wo-1", state: "report", report: "Status: done", aborted: false });

      fire("session_start", { reason: "resume" }, { ...lead.ctx, sessionManager: { ...lead.ctx.sessionManager, getSessionId: () => "lead", getSessionDir: () => sessionDir } });
      assert.deepEqual(sentMessages.map(({ message }) => [message.customType, message.details.name, message.details.re ?? message.details.id]), [
        ["subagent_question", "api", "wo-3"], ["subagent_report", "api", "wo-2"], ["subagent_undelivered", "api", undefined],
      ]);
      const note = sentMessages[2];
      assert.match(note.message.content, /^Sub-agent "api" ended while the lead was away\./);
      assert.match(note.message.content, /Orders accepted but never reported:\n- wo-3 \(accepted\)/);
      assert.match(note.message.content, /1 undelivered message\(s\):\n\n1\. \[orchestrator order wo-4\] Goal: later/);
      assert.deepEqual(note.options, { triggerTurn: true, deliverAs: "steer" });
      assert.deepEqual(orderStates(makeChild(dir, { sessionFile: ended.sessionFile })), { "wo-2": "reported", "wo-3": "reported", "wo-4": "reported" });
      assert.deepEqual(queuedFiles(`${ended.sessionFile}.reports`), []);
      assert.equal(queuedFiles(`${web.sessionFile}.reports`).length, 1, "a live child's queue is its watcher's");

      // The next start finds nothing left to say.
      sentMessages.length = 0;
      fire("session_start", { reason: "resume" }, { ...lead.ctx, sessionManager: { ...lead.ctx.sessionManager, getSessionId: () => "lead", getSessionDir: () => sessionDir } });
      assert.deepEqual(sentMessages, []);
    } finally {
      runningMap.clear();
      tmux.restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** Children registered by lead `lead` in `dir`, a fake tmux running `script`, and `start()`: the lead starting (session_start). */
  async function endedChildren(dir: string, script: string) {
    const { writeSubagentLoadout } = await import("../pi-extension/subagents/session.ts");
    const sessionDir = join(dir, "sessions");
    const registryDir = join(sessionDir, "artifacts", "lead");
    const register = (name: string, tmuxSocket?: string) => {
      const sessionFile = join(dir, `${name}.jsonl`);
      writeFileSync(sessionFile, JSON.stringify({ type: "session", id: `${name}-session` }) + "\n");
      writeSubagentLoadout(sessionFile, { agent: "repo", toolAllowlist: null, model: null, thinking: null, systemPromptMode: null, identity: null, spawnable: null, autoExit: false, cwd: join(dir, name), agentDir: null });
      registerName(registryDir, name, { sessionFile, sessionId: `${name}-session`, lastOrder: 4, ...(tmuxSocket ? { tmuxSocket } : {}) });
      const child = makeChild(dir, { name, sessionFile });
      setOrderState(child, "wo-2", "accepted");
      queueInboxMessage(sessionFile, { v: 2, id: "wo-3", kind: "order", text: "Goal: later" });
      return child;
    };
    const tmux = fakeTmux({ pane: null, script: () => script });
    const mock = createMockExtensionApi();
    (subagentsModule as any).default(mock.api);
    runningMap.clear();
    const start = () => mock.fire("session_start", { reason: "resume" }, { ...mock.lead.ctx, sessionManager: { ...mock.lead.ctx.sessionManager, getSessionId: () => "lead", getSessionDir: () => sessionDir } });
    return { ...mock, register, start, tmux };
  }
  const notes = (lead: any) => lead.entries.filter((entry: any) => entry.customType === "subagent_undelivered").map((entry: any) => entry.details.name);

  it("A2-6 review: a close note Esc drops is sent again, and one that can't be saved consumes nothing", async () => {
    const dir = createTestDir("pi-v2-ended-esc-");
    const { register, start, tmux, lead } = await endedChildren(dir, "exit 0");
    try {
      const api = register("api", "/tmp/flock-test.sock");
      lead.start(); // The lead is busy when it starts (e.g. resumed mid-run).
      start();
      lead.abort(); // Esc, then the run settles: the note goes now.
      deliverPendingReport(api); // a later drain confirms it
      assert.deepEqual(notes(lead), ["api"]);
      assert.deepEqual(queuedFiles(`${api.sessionFile}.reports`), [], "its envelope goes once the lead has it");
      assert.equal(childOrders(makeChild(dir, { sessionFile: api.sessionFile })).get("wo-2")?.state, "reported");

      // A lead that stops before the note lands: the next start sends the saved note, and only that one.
      const web = register("web", "/tmp/flock-test.sock");
      lead.failRuns(Infinity);
      start();
      assert.equal(queuedFiles(`${web.sessionFile}.reports`).length, 1, "saved");
      assert.equal(queuedInbox(web.sessionFile).length, 0, "then the inbox moved");
      assert.deepEqual(notes(lead), ["api"], "lost");
      lead.failRuns(0);
      start(); // the restarted lead
      assert.deepEqual(notes(lead), ["api", "web"]);
      assert.deepEqual(queuedFiles(`${web.sessionFile}.reports`), []);

      // Can't be saved: the note goes from memory, and the inbox and orders are closed once the lead has it.
      const db = register("db", "/tmp/flock-test.sock");
      mkdirSync(`${db.sessionFile}.reports`);
      fs.chmodSync(`${db.sessionFile}.reports`, 0o500);
      start();
      fs.chmodSync(`${db.sessionFile}.reports`, 0o700);
      assert.ok(notes(lead).includes("db"));
      assert.equal(queuedInbox(db.sessionFile).length, 0);
      assert.equal(childOrders(makeChild(dir, { sessionFile: db.sessionFile })).get("wo-2")?.state, "reported");
    } finally {
      runningMap.clear();
      tmux.restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("A2-6 review: a child is closed only when the tmux server it was launched on says its pane is gone", async () => {
    const dir = createTestDir("pi-v2-ended-servers-");
    writeFileSync(join(dir, "panes"), JSON.stringify({ owner: "lead", id: "w1", name: "live", sessionFile: join(dir, "live.jsonl") }) + "\n");
    const script = [
      `[ "$1" = -S ] || exit 0`,
      `case "$2" in`,
      `  /sock/a) cat '${join(dir, "panes")}';;`,
      `  /sock/denied) echo "error connecting to /sock/denied (Permission denied)" >&2; exit 1;;`,
      `  /sock/gone) echo "error connecting to /sock/gone (No such file or directory)" >&2; exit 1;;`,
      `esac`,
    ].join("\n");
    const { register, start, tmux, lead } = await endedChildren(dir, script);
    try {
      const children = [register("live", "/sock/a"), register("denied", "/sock/denied"), register("old"), register("ended", "/sock/gone")];
      start();
      assert.deepEqual(notes(lead), ["ended"]);
      for (const child of children.slice(0, 3)) {
        assert.equal(queuedInbox(child.sessionFile).length, 1, `${child.name}: inbox kept`);
        assert.equal(childOrders(makeChild(dir, { sessionFile: child.sessionFile })).get("wo-2")?.state, "accepted", `${child.name}: order open`);
      }
    } finally {
      runningMap.clear();
      tmux.restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("A2-6 review 3: a saved close whose inbox move failed finishes it later and never gives a second note", () => {
    const dir = createTestDir("pi-v2-close-resume-");
    try {
      const child = makeChild(dir);
      setOrderState(child, "wo-2", "accepted");
      queueInboxMessage(child.sessionFile, { v: 2, id: "wo-3", kind: "order", text: "Goal: later" });
      const blocked = `${child.sessionFile}.inbox.undelivered-7`;
      mkdirSync(blocked); // the inbox move fails
      const quiet = userClosedNote(child, { name: "api", task: "", summary: "", exitCode: 0, elapsed: 5 });
      const first = closeNote(child, quiet, 7);
      assert.equal(first.message.customType, "subagent_undelivered");
      assert.equal(queuedInbox(child.sessionFile).length, 1, "not moved");

      // The lead restarts with the note saved but not yet delivered: closing again lists nothing twice.
      assert.equal(closeNote(makeChild(dir), quiet, 8), quiet);
      assert.equal(queuedInbox(child.sessionFile).length, 1, "still blocked");
      // Unblocked: the saved plan finishes the move, under its own name.
      rmSync(blocked, { recursive: true });
      assert.equal(closeNote(makeChild(dir), quiet, 9), quiet);
      assert.equal(queuedInbox(child.sessionFile).length, 0);
      assert.match(readFileSync(blocked, "utf8"), /Goal: later/);
      assert.equal(existsSync(`${child.sessionFile}.inbox.undelivered-9`), false);
      assert.equal(childOrders(makeChild(dir)).get("wo-2")?.state, "reported");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("closes with ONE message listing unreported orders and undelivered inbox lines", () => {
    const dir = createTestDir("pi-v2-close-");
    runningMap.clear();
    try {
      const child = makeChild(dir);
      registerName(child.registryDir, "api", { sessionFile: child.sessionFile, sessionId: null });
      runningMap.set("c1", child);
      setOrderState(child, "wo-1", "reported");
      setOrderState(child, "wo-2", "accepted");
      handleSubagentSteer({ name: "api", message: "Goal: three" }); // wo-1: the registry entry has no counter yet
      const quiet = userClosedNote(child, { name: "api", task: "", summary: "", exitCode: 0, elapsed: 5 });
      const note = closeNote(child, quiet, 7);
      assert.equal(note.message.customType, "subagent_undelivered");
      assert.deepEqual(note.options, { triggerTurn: true, deliverAs: "steer" });
      assert.match(note.message.content, /^Sub-agent "api" closed by the user with open work\./);
      assert.match(note.message.content, /Orders accepted but never reported:\n- wo-2 \(accepted\)/);
      assert.match(note.message.content, /1 undelivered message\(s\):\n\n1\. \[orchestrator order wo-1\] Goal: three/);
      assert.deepEqual(note.message.details.openOrders, ["wo-2 (accepted)"]);
      assert.equal(openOrdersLabel(child), "", "the close message is every open order's terminal reply");
      // Nothing left: a second close is the quiet note again.
      assert.equal(closeNote(child, quiet), quiet);
    } finally {
      runningMap.clear();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("shows a late report on an order a close note already closed without waking the lead (B11)", async () => {
    const { queueReport } = await import("../pi-extension/subagents/reports.ts");
    const dir = createTestDir("pi-v2-late-");
    const { api, sentMessages, startSession } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    startSession();
    try {
      const child = makeChild(dir);
      setOrderState(child, "wo-1", "accepted");
      const quiet = userClosedNote(child, { name: "api", task: "", summary: "", exitCode: 0, elapsed: 5 });
      const note = closeNote(child, quiet, 7);
      assert.deepEqual(note.message.details.openOrders, ["wo-1 (accepted)"]);
      rmSync(note.envelope); // The close note reached the lead.

      // Reopened: the aborted wo-1 report queued as the pane died arrives, then wo-2 reports normally.
      const reopened = makeChild(dir);
      setOrderState(reopened, "wo-2", "accepted");
      queueReport(reopened.sessionFile, { v: 2, re: "wo-1", state: "report", report: "half done", aborted: true });
      queueReport(reopened.sessionFile, { v: 2, re: "wo-2", state: "report", report: "Status: done", aborted: false });
      deliverPendingReport(reopened);
      assert.deepEqual(sentMessages.map(({ message, options }) => [message.details.re, message.details.late, options.triggerTurn]), [
        ["wo-1", true, false], ["wo-2", undefined, true],
      ]);
      assert.match(sentMessages[0].message.content, /late report on wo-1 \(aborted\), ignored: wo-1 is already closed\.\n\nhalf done$/);
      assert.equal(reopened.lastReport.re, "wo-2", "a late report never replaces the latest one");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("A2-25: takes a follow-up report typed in the pane as the order's latest report, not a late one", async () => {
    const { queueReport } = await import("../pi-extension/subagents/reports.ts");
    const dir = createTestDir("pi-v2-follow-up-");
    const { api, sentMessages, startSession } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    startSession();
    try {
      const child = makeChild(dir);
      setOrderState(child, "wo-1", "accepted");
      queueReport(child.sessionFile, { v: 2, re: "wo-1", state: "report", report: "Status: blocked", aborted: false, fields: { status: "blocked" } });
      deliverPendingReport(child);
      queueReport(child.sessionFile, { v: 2, re: "wo-1", state: "report", report: "Status: done", aborted: false, fields: { status: "done" }, followUp: true });
      deliverPendingReport(child);
      assert.deepEqual(sentMessages.map(({ message, options }) => [message.details.re, message.details.late, message.details.followUp, options.triggerTurn]), [
        ["wo-1", undefined, undefined, true], ["wo-1", undefined, true, true],
      ]);
      assert.match(sentMessages[1].message.content, /reports on wo-1 \(follow-up typed in its pane\) \[done\]:\n\nStatus: done$/);
      assert.deepEqual(orderStates(child), { "wo-1": "reported" });
      assert.equal(child.lastReport.status, "done");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats an auto-exit child's final result as the reply to all its open orders", () => {
    const dir = createTestDir("pi-v2-auto-");
    try {
      const child = makeChild(dir, { persistent: false });
      setOrderState(child, "wo-1", "accepted");
      setOrderState(child, "wo-2", "accepted");
      const result = { message: { customType: "subagent_result", content: "done", display: true }, options: { triggerTurn: true, deliverAs: "steer" } };
      const final = closeNote(child, result);
      assert.deepEqual([final.message, final.options], [result.message, result.options]);
      assert.ok(existsSync(final.envelope), "saved before its orders close");
      assert.deepEqual(orderStates(makeChild(dir)), { "wo-1": "reported", "wo-2": "reported" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("A2-6 review 3: an auto-exit result that can't be saved closes its orders only once the lead has it, and Esc doesn't lose it", async () => {
    const dir = createTestDir("pi-v2-auto-unsaved-");
    const { api, startSession, lead } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    startSession();
    try {
      const child = makeChild(dir, { persistent: false });
      setOrderState(child, "wo-1", "accepted");
      mkdirSync(`${child.sessionFile}.reports`);
      fs.chmodSync(`${child.sessionFile}.reports`, 0o500);
      const result = { message: { customType: "subagent_result", content: "done", display: true }, options: { triggerTurn: true, deliverAs: "steer" } };
      const final = closeNote(child, result);
      assert.equal(final.envelope, undefined);
      assert.equal(childOrders(makeChild(dir)).get("wo-1")?.state, "accepted", "open until the lead has its reply");
      lead.start();
      sendFinal(child.sessionFile, final);
      lead.abort(); // Esc in the busy lead, then the run settles: the result goes now.
      lead.settle(); // the run it started settles: confirmed
      assert.deepEqual(lead.entries.map((entry) => entry.content), ["done"]);
      assert.equal(childOrders(makeChild(dir)).get("wo-1")?.state, "reported");
    } finally {
      fs.chmodSync(`${dir}/api.jsonl.reports`, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("protocol nudges (P-9, P-10)", () => {
  const runningMap = runningSubagents as Map<string, any>;
  const MIN = 60_000;
  const config = { questionMs: 10 * MIN, orderMs: 15 * MIN };
  const makeChild = (dir: string) => ({
    id: "c1", name: "api", task: "", surface: "%7", startTime: 0, interactive: true, persistent: true,
    sessionFile: join(dir, "api.jsonl"), statusState: createStatusState({ startTimeMs: 0 }),
  });

  const delivered = (id: string, min: number) =>
    `Reminder: "api" still waits for your answer to ${id} (re wo-7), delivered to you ${min}m ago. Reply with subagent_message({ name: "api", kind: "answer", re: "${id}", message: "…" }).`;

  it("reads reminder thresholds from env with 10/15 min defaults", async () => {
    const { loadReminderConfig } = await import("../pi-extension/subagents/reminders.ts");
    assert.deepEqual(loadReminderConfig({}), config);
    assert.deepEqual(loadReminderConfig({ PI_FLOCK_QUESTION_REMIND_MS: "1000", PI_FLOCK_ORDER_REMIND_MS: "2000" }), { questionMs: 1000, orderMs: 2000 });
    assert.deepEqual(loadReminderConfig({ PI_FLOCK_QUESTION_REMIND_MS: "x", PI_FLOCK_ORDER_REMIND_MS: "-5" }), config);
  });

  it("reminds once about an unanswered question and re-arms after the phase changes", async () => {
    const { dueReminders } = await import("../pi-extension/subagents/reminders.ts");
    const clocks = new Map();
    const asking = { name: "api", phase: "question", order: "wo-7" };
    assert.deepEqual(dueReminders(clocks, asking, 0, config), []);
    assert.deepEqual(dueReminders(clocks, asking, 9 * MIN, config), []);
    assert.deepEqual(dueReminders(clocks, asking, 12 * MIN, config), ['Reminder: "api" has waited 12m for an answer (re wo-7).']);
    assert.deepEqual(dueReminders(clocks, asking, 30 * MIN, config), [], "once only");
    dueReminders(clocks, { ...asking, phase: "working" }, 31 * MIN, config);
    assert.deepEqual(dueReminders(clocks, asking, 32 * MIN, config), []);
    assert.deepEqual(dueReminders(clocks, asking, 42 * MIN, config), ['Reminder: "api" has waited 10m for an answer (re wo-7).']);
  });

  it("reminds once per unanswered q-N and drops answered questions (P-6, P-9)", async () => {
    const { dueReminders } = await import("../pi-extension/subagents/reminders.ts");
    const clocks = new Map();
    const asking = { name: "api", phase: "question", order: "wo-7", questions: [{ id: "q-1", re: "wo-7" }] };
    dueReminders(clocks, asking, 0, config);
    const both = { ...asking, questions: [...asking.questions, { id: "q-2", re: "wo-7" }] };
    assert.deepEqual(dueReminders(clocks, both, 5 * MIN, config), []);
    assert.deepEqual(dueReminders(clocks, both, 10 * MIN, config), [delivered("q-1", 10)]);
    assert.deepEqual(dueReminders(clocks, both, 15 * MIN, config), [delivered("q-2", 10)]);
    assert.deepEqual(dueReminders(clocks, { ...asking, questions: [{ id: "q-2", re: "wo-7" }] }, 16 * MIN, config), []);
    assert.deepEqual([...clocks.keys()], ["question:q-2"], "the answered question's clock is dropped");
  });

  it("tracks delivered question ids per child and settles them with answers (P-6, P-9)", async () => {
    const { queueQuestion } = await import("../pi-extension/subagents/reports.ts");
    const dir = createTestDir("pi-nudge-q-");
    const tmux = fakeTmux({ pane: null, script: () => "exit 0" });
    const { api, sentMessages, startSession } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    startSession();
    try {
      const child = { ...makeChild(dir), surface: "%pi-test-nudge-q", registryDir: join(dir, "artifacts") };
      registerName(child.registryDir, "api", { sessionFile: child.sessionFile, sessionId: null });
      runningMap.clear();
      runningMap.set("c1", child);
      queueQuestion(child.sessionFile, { v: 2, id: "q-1", re: "wo-7", audience: "orchestrator", name: "api", agent: "", question: "a?" });
      queueQuestion(child.sessionFile, { v: 2, id: "q-2", re: "wo-7", audience: "orchestrator", name: "api", agent: "", question: "b?" });
      deliverPendingQuestion(child);
      assert.deepEqual([...child.questions.keys()], ["q-1", "q-2"]);
      handleSubagentSteer({ name: "api", message: "a", kind: "answer", re: "q-1" });
      assert.deepEqual([...child.questions.keys()], ["q-2"]);
      sentMessages.length = 0;
      const phases = new Map([["%pi-test-nudge-q", "question"]]);
      sendDueReminders(api, 0, phases, config);
      sendDueReminders(api, 10 * MIN, phases, config);
      assert.deepEqual(sentMessages.map(({ message }) => message.content), [delivered("q-2", 10)]);
      handleSubagentSteer({ name: "api", message: "all", kind: "answer" });
      assert.equal(child.questions.size, 0, "an answer without re settles every question");
    } finally {
      runningMap.clear();
      tmux.restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reminds once about an open order only while the child is idle", async () => {
    const { dueReminders } = await import("../pi-extension/subagents/reminders.ts");
    const clocks = new Map();
    const line = 'Reminder: "api" is idle with order wo-7 open and no report. Check its pane or send a follow-up.';
    assert.deepEqual(dueReminders(clocks, { name: "api", phase: "working", order: "wo-7" }, 0, config), []);
    assert.deepEqual(dueReminders(clocks, { name: "api", phase: "working", order: "wo-7" }, 60 * MIN, config), [], "working is not idle");
    assert.deepEqual(dueReminders(clocks, { name: "api", phase: "reported", order: "wo-7" }, 61 * MIN, config), []);
    assert.deepEqual(dueReminders(clocks, { name: "api", phase: "reported", order: "wo-7" }, 76 * MIN, config), [line]);
    assert.deepEqual(dueReminders(clocks, { name: "api", phase: "reported", order: "wo-7" }, 99 * MIN, config), [], "once only");
    assert.deepEqual(dueReminders(new Map(), { name: "api", phase: "ready" }, 0, config), []);
    const noOrder = new Map();
    dueReminders(noOrder, { name: "api", phase: "ready" }, 0, config);
    assert.deepEqual(dueReminders(noOrder, { name: "api", phase: "ready" }, 99 * MIN, config), [], "no open order, no reminder");
  });

  it("steers reminders from open orders and pane phases, and marks the widget row", () => {
    const dir = createTestDir("pi-nudge-");
    const { api, sentMessages } = createMockExtensionApi();
    try {
      const child = makeChild(dir);
      setOrderState(child, "wo-7", "accepted");
      runningMap.clear();
      runningMap.set("c1", child);
      const phases = new Map([["%7", "question"]]);
      sendDueReminders(api, 0, phases, config);
      sendDueReminders(api, 12 * MIN, phases, config);
      sendDueReminders(api, 13 * MIN, phases, config);
      assert.equal(sentMessages.length, 1);
      assert.equal(sentMessages[0].message.customType, "subagent_status");
      assert.equal(sentMessages[0].message.content, 'Reminder: "api" has waited 12m for an answer (re wo-7).');
      assert.deepEqual(sentMessages[0].options, { triggerTurn: true, deliverAs: "steer" });
      assert.match(renderFlockPanelLines([child], 120, phases).join("\n"), /api\x1b\[0m ⏰/);
      setOrderState(child, "wo-7", "reported");
      sendDueReminders(api, 14 * MIN, new Map([["%7", "done"]]), config);
      assert.doesNotMatch(renderFlockPanelLines([child], 120).join("\n"), /⏰/);
    } finally {
      runningMap.clear();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("A2-35: no idle-order reminder while that order's report waits in `.reports/` for a busy lead; it re-arms if the report goes", async () => {
    const { queueReport, queuedFiles } = await import("../pi-extension/subagents/reports.ts");
    const dir = createTestDir("pi-nudge-queued-");
    const { api, sentMessages } = createMockExtensionApi();
    try {
      const child = makeChild(dir);
      setOrderState(child, "wo-7", "accepted");
      runningMap.clear();
      runningMap.set("c1", child);
      const phases = new Map([["%7", "done"]]);
      // The child reported; the lead is busy, so the report is still queued, not delivered.
      queueReport(child.sessionFile, { v: 2, re: "wo-7", state: "report", report: "Status: done", aborted: false, fields: { status: "done" } });
      sendDueReminders(api, 0, phases, config);
      sendDueReminders(api, 20 * MIN, phases, config);
      assert.deepEqual(sentMessages, [], "its report is on its way");
      // The report went without reaching the lead: the order is open and idle again, its clock starts now.
      for (const file of queuedFiles(`${child.sessionFile}.reports`)) rmSync(file);
      sendDueReminders(api, 21 * MIN, phases, config);
      sendDueReminders(api, 35 * MIN, phases, config);
      assert.deepEqual(sentMessages, []);
      sendDueReminders(api, 36 * MIN, phases, config);
      assert.deepEqual(sentMessages.map(({ message }) => message.content), ['Reminder: "api" is idle with order wo-7 open and no report. Check its pane or send a follow-up.']);
    } finally {
      runningMap.clear();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("shows a takeover as a dim display-only message that keeps the order open", async () => {
    const { queueReport } = await import("../pi-extension/subagents/reports.ts");
    const dir = createTestDir("pi-takeover-");
    const { api, sentMessages, registeredMessageRenderers, startSession } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    startSession();
    try {
      const child = makeChild(dir);
      setOrderState(child, "wo-7", "accepted");
      queueReport(child.sessionFile, { v: 2, re: "wo-7", state: "takeover", report: "User took over during wo-7" });
      deliverPendingReport(child);
      assert.equal(sentMessages.length, 1);
      assert.equal(sentMessages[0].message.customType, "subagent_takeover");
      assert.equal(sentMessages[0].message.content, 'Sub-agent "api": User took over during wo-7');
      assert.deepEqual(sentMessages[0].options, { triggerTurn: false });
      assert.equal(openOrdersLabel(child), "wo-7");
      const renderer = registeredMessageRenderers.find(({ name }) => name === "subagent_takeover").renderer;
      const theme = { fg: (color: string, text: string) => `<${color}>${text}` };
      assert.ok(renderer(sentMessages[0].message, {}, theme).render(80).join("").startsWith(`${paletteModule.PALETTE.ready.ansi}  ↪ Sub-agent "api": User took over during order 7`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("protocol v2 inbox notes at the parent (A2-3)", () => {
  it("steers the lead with the messages a starting child will not run and keeps the order open", async () => {
    const { queueReport } = await import("../pi-extension/subagents/reports.ts");
    const dir = createTestDir("pi-maybe-");
    const { api, sentMessages, startSession } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    startSession();
    try {
      const child = { id: "c1", name: "api", agent: "repo", surface: "%7", sessionFile: join(dir, "api.jsonl"), startTime: 0, statusState: createStatusState({ startTimeMs: 0 }) } as any;
      setOrderState(child, "wo-2", "accepted");
      queueReport(child.sessionFile, { v: 2, state: "maybe-delivered", ids: ["wo-2"], report: "1 message(s) were taken before a restart …" });
      queueReport(child.sessionFile, { v: 2, state: "pre-upgrade", ids: ["wo-1"], report: "Found 1 message(s) from before the pi-flock upgrade …" });
      deliverPendingReport(child);
      assert.deepEqual(sentMessages.map(({ message, options }) => [message.customType, message.content, message.details.state, options]), [
        ["subagent_inbox_note", 'Sub-agent "api": 1 message(s) were taken before a restart …', "maybe-delivered", { triggerTurn: true, deliverAs: "steer" }],
        ["subagent_inbox_note", 'Sub-agent "api": Found 1 message(s) from before the pi-flock upgrade …', "pre-upgrade", { triggerTurn: true, deliverAs: "steer" }],
      ]);
      assert.equal(openOrdersLabel(child), "wo-2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("protocol v2 questions and reports at the parent (P-6, P-7)", () => {
  // The report renderers draw key hints with pi's theme.
  before(async () => (await import("@earendil-works/pi-coding-agent")).initTheme());
  const theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t, inverse: (t: string) => t };
  const plain = (lines: string[]) => lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  const makeChild = (dir: string) => ({
    id: "c1", name: "api", agent: "repo", task: "", surface: "%pi-test-qr", startTime: Date.now(), interactive: true, persistent: true,
    sessionFile: join(dir, "api.jsonl"), registryDir: join(dir, "artifacts"),
    statusState: createStatusState({ startTimeMs: 0 }),
  });

  /** Fake tmux and no TMUX_PANE, so attention flags never touch the developer's real panes. */
  function withFakeTmux(run: (dir: string) => Promise<void> | void) {
    return async () => {
      const tmux = fakeTmux({ pane: null, script: () => "exit 0" });
      try {
        await run(tmux.dir);
      } finally {
        tmux.restore();
      }
    };
  }

  it("delivers questions with id, order and audience; user questions tell the orchestrator to ask the user", withFakeTmux(async (dir) => {
    const { queueQuestion } = await import("../pi-extension/subagents/reports.ts");
    // A headless child routes the user's question here, so the lead model asks the user.
    {
      const { api, sentMessages, registeredMessageRenderers, fire, lead } = createMockExtensionApi();
      (subagentsModule as any).default(api);
      const notes: string[] = [];
      fire("session_start", {}, { ...lead.ctx, hasUI: true,
        ui: { setStatus() {}, setWidget() {}, notify: (text: string, level: string) => notes.push(`${level}: ${text}`) } });
      const child = makeChild(dir);
      queueQuestion(child.sessionFile, { v: 2, id: "q-3", re: "wo-7", audience: "user", name: "api", agent: "repo", question: "Ship on\nFriday?" });
      queueQuestion(child.sessionFile, { v: 2, id: "q-4", audience: "orchestrator", name: "api", agent: "repo", question: "Which port?" });
      deliverPendingQuestion(child);
      // The user hears about their question once, with where to answer it; lead questions stay with the lead.
      assert.deepEqual(notes, ["warning: api asks you: Ship on Friday? — /flock then a, or answer in its pane"]);
      queueQuestion(child.sessionFile, { v: 2, id: "q-3", re: "wo-7", audience: "user", name: "api", agent: "repo", question: "Ship on\nFriday?" });
      deliverPendingQuestion(child);
      assert.equal(notes.length, 1, "a re-delivered q-3 does not notify again");
      sentMessages.splice(2);
      const [user, orch] = sentMessages.map(({ message }) => message);
      assert.match(user.content, /^Sub-agent "api" asks q-3 \(re wo-7\) \(\d+s\):\n\nShip on\nFriday\?/);
      assert.match(user.content, /The child asked for the USER's decision: ask the user \(ask_user_question\) and relay the answer; do not answer yourself\./);
      assert.match(user.content, /subagent_message\(\{ name: "api", kind: "answer", re: "q-3", message: "…" \}\)/);
      assert.deepEqual([user.details.id, user.details.re, user.details.audience], ["q-3", "wo-7", "user"]);
      assert.match(orch.content, /^Sub-agent "api" asks q-4 \(/);
      assert.doesNotMatch(orch.content, /USER's decision/);

      const { renderer } = registeredMessageRenderers.find((entry: any) => entry.name === "subagent_question");
      const userRaw = renderer(user, { expanded: true }, theme).render(120).join("\n");
      const userBox = plain([userRaw]);
      assert.match(userBox, /asks question 3 on order 7 → user  YOU /);
      const amber = paletteModule.PALETTE.question.ansi;
      assert.ok(userRaw.includes(`${amber}?`) && userRaw.includes(`${amber} YOU `), "question icon and YOU tag are question amber");
      assert.match(userBox, /re: "q-3"/);
      assert.doesNotMatch(plain(renderer(orch, { expanded: false }, theme).render(120)), /→ user|YOU/);
    }
  }));

  it("puts report fields into details and a header chip; reports without fields have no chip", withFakeTmux(async (dir) => {
    const { queueReport, formatReportChip } = await import("../pi-extension/subagents/reports.ts");
    const { api, sentMessages, registeredMessageRenderers, startSession } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    startSession();
    const child = makeChild(dir);
    const fields = { status: "done" as const, contractChanges: "GET /x", branch: "feat/x", commit: "abc1234def" };
    assert.equal(formatReportChip(fields), "done · contract changes · branch feat/x@abc1234");
    assert.equal(formatReportChip({ status: "partial", commit: "abc1234", openQuestions: "?" }), "partial · commit abc1234 · open questions");
    queueReport(child.sessionFile, { v: 2, re: "wo-1", state: "report", report: "Status: done\nContract changes: GET /x", aborted: false, fields });
    queueReport(child.sessionFile, { v: 2, re: "wo-2", state: "report", status: "cancelled", report: "Stopped", aborted: true, fields: { status: "cancelled" } });
    queueReport(child.sessionFile, { v: 2, state: "report", report: "plain prose", aborted: false });
    deliverPendingReport(child);
    const [withFields, cancelled, plainReport] = sentMessages.map(({ message }) => message);
    assert.equal(withFields.content, `Sub-agent "api" reports on wo-1 [done · contract changes · branch feat/x@abc1234]:\n\nStatus: done\nContract changes: GET /x\n\n` +
      "Contract changes reported: pass them verbatim into each consumer's work order.\nCandidate consumers: none in this session yet; spawn one per consumer repo.");
    assert.deepEqual(withFields.details.fields, fields);
    assert.match(cancelled.content, /^Sub-agent "api" reports on wo-2 \(aborted\) \[cancelled\]:/);
    assert.equal(plainReport.content, `Sub-agent "api" reports:\n\nplain prose`);
    assert.equal(plainReport.details.fields, undefined);

    const { renderer } = registeredMessageRenderers.find((entry: any) => entry.name === "subagent_report");
    const collapsed = plain(renderer(withFields, { expanded: false }, theme).render(120));
    assert.match(collapsed, /✓ api \(repo\) — reports order 1 · done · contract changes · branch feat\/x@abc1234/);
    assert.match(collapsed, /Contract changes: GET \/x/);
    assert.doesNotMatch(collapsed, /Sub-agent "api" reports/, "the content header is not repeated in the body");
    const long = { ...plainReport, content: `Sub-agent "api" reports:\n\n${Array.from({ length: 9 }, (_, i) => `line ${i}`).join("\n")}` };
    const plainBox = plain(renderer(long, { expanded: false }, theme).render(120));
    // The status chip takes the palette colour of its report status.
    const { PALETTE } = paletteModule;
    const chipPhases = { done: "done", blocked: "failed", partial: "interrupted", cancelled: "ready", failed: "failed", unknown: "reported" } as const;
    for (const [status, phase] of Object.entries(chipPhases)) {
      const msg = { ...withFields, details: { ...withFields.details, fields: { status } } };
      const header = renderer(msg, { expanded: false }, theme).render(120).find((line: string) => line.includes("reports"));
      assert.ok(header.includes(`${PALETTE[phase].ansi}${status}`), `${status} chip is ${phase}`);
    }
    assert.match(plainBox, /◆ api \(repo\) — reports/);
    assert.match(plainBox, /… 4 more lines/);
    assert.match(renderer(long, { expanded: true }, theme).render(120).join("\n"), /line 8/);
  }));

  it("relays contract changes: verbatim in the lead's message and card, consumers from other repos (item 12)", withFakeTmux(async (dir) => {
    const { queueReport } = await import("../pi-extension/subagents/reports.ts");
    const { parseReportFields } = await import("../pi-extension/subagents/child-report.ts");
    const { writeSubagentLoadout } = await import("../pi-extension/subagents/session.ts");
    const runningMap = runningSubagents as Map<string, any>;
    const { api, sentMessages, registeredMessageRenderers, startSession } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    startSession();
    const { renderer } = registeredMessageRenderers.find((entry: any) => entry.name === "subagent_report");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=Pi Test", "-c", "user.email=pi-test@example.invalid", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { stdio: "ignore" });
    const repo = (name: string) => {
      const path = join(dir, name);
      mkdirSync(path, { recursive: true });
      git(path, "init", "-q");
      git(path, "commit", "-q", "--allow-empty", "-m", "init");
      return path;
    };
    const apiRepo = repo("api");
    const webRepo = repo("web");
    const appDir = join(dir, "app");
    mkdirSync(join(apiRepo, "packages", "client"), { recursive: true });
    mkdirSync(appDir);
    // A worktree of api outside its folder: same git common dir, other path.
    git(apiRepo, "worktree", "add", "-q", "-b", "docs", join(dir, "api-docs-wt"));
    const provider = { ...makeChild(dir), cwd: apiRepo };
    // Live: the provider, a worktree and a subfolder of its repo, and a consumer; closed: a consumer and a stale child whose cwd is gone.
    runningMap.set("c1", provider);
    runningMap.set("c2", { ...makeChild(dir), id: "c2", name: "api-docs", cwd: join(dir, "api-docs-wt") });
    runningMap.set("c3", { ...makeChild(dir), id: "c3", name: "api-client", cwd: join(apiRepo, "packages", "client") });
    runningMap.set("c4", { ...makeChild(dir), id: "c4", name: "web", cwd: webRepo });
    const closed = (name: string, cwd: string) => {
      const file = join(dir, `${name}.jsonl`);
      writeFileSync(file, JSON.stringify({ type: "session", id: `${name}-session` }) + "\n");
      writeSubagentLoadout(file, { agent: "repo", toolAllowlist: null, model: null, thinking: null, systemPromptMode: null, identity: null, spawnable: null, autoExit: false, cwd, agentDir: null } as any);
      registerName(provider.registryDir, name, { sessionFile: file, sessionId: `${name}-session`, lastOrder: 1 });
    };
    closed("app", appDir);
    closed("stale", join(dir, "gone", "old-checkout"));
    try {
      const none = "Status: done\nContract changes: none\nBranch/commit: uncommitted";
      queueReport(provider.sessionFile, { v: 2, re: "wo-1", state: "report", report: none, aborted: false, fields: parseReportFields(none) });
      const contract = "GET /v2/odds now returns `price` as a string\nPOST /v2/bets requires `idempotencyKey`";
      const real = `Status: done\nChanges: api routes\nContract changes: ${contract}\nVerification: npm test`;
      queueReport(provider.sessionFile, { v: 2, re: "wo-2", state: "report", report: real, aborted: false, fields: parseReportFields(real) });
      deliverPendingReport(provider);
      const [quiet, relayed] = sentMessages.map(({ message }) => message);

      assert.equal(quiet.content, `Sub-agent "api" [${apiRepo}] reports on wo-1 [done]:\n\n${none}`, "Contract changes: none adds nothing");
      assert.equal(quiet.details.consumers, undefined);
      assert.doesNotMatch(plain(renderer(quiet, { expanded: false }, theme).render(120)), /⇄/);

      assert.equal(relayed.content, `Sub-agent "api" [${apiRepo}] reports on wo-2 [done · contract changes]:\n\n${real}\n\n` + [
        "Contract changes reported: pass them verbatim into each consumer's work order.",
        `Candidate consumers (other repos, this session): web (live, ${webRepo}), app (closed, ${appDir}).`,
        "A closed one reopens when you message it with subagent_message.",
      ].join("\n"));
      assert.equal(relayed.details.fields.contractChanges, contract);
      assert.deepEqual(relayed.details.consumers, ["web", "app"], "not the provider, its repo's worktrees or subfolders, nor a child whose cwd is gone");
      const card = plain(renderer(relayed, { expanded: false }, theme).render(120)).split("\n");
      const at = card.findIndex((line) => line.includes("⇄ Contract changes · relay verbatim to web, app"));
      assert.ok(at > 0, "contract block in the collapsed card");
      assert.match(card[at + 1], /GET \/v2\/odds now returns `price` as a string/);
      assert.match(card[at + 2], /POST \/v2\/bets requires `idempotencyKey`/);
    } finally {
      runningMap.clear();
    }
  }));

  it("RL-1: `internal:` and legacy prefixes add no note; only persistent writing children in other repos are candidates", withFakeTmux(async (dir) => {
    const { queueReport } = await import("../pi-extension/subagents/reports.ts");
    const { writeSubagentLoadout } = await import("../pi-extension/subagents/session.ts");
    const runningMap = runningSubagents as Map<string, any>;
    const { api, sentMessages, registeredMessageRenderers, startSession } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    startSession();
    const { renderer } = registeredMessageRenderers.find((entry: any) => entry.name === "subagent_report");
    const provider = { ...makeChild(dir), cwd: join(dir, "api") };
    const webRepo = join(dir, "web");
    for (const path of [provider.cwd, webRepo]) mkdirSync(path);
    const loadout = (name: string, agent: string, autoExit: boolean, toolAllowlist: string | null) => {
      const file = join(dir, `${name}.jsonl`);
      writeFileSync(file, JSON.stringify({ type: "session", id: `${name}-session` }) + "\n");
      writeSubagentLoadout(file, { agent, toolAllowlist, model: null, thinking: null, systemPromptMode: null, identity: null, spawnable: null, autoExit, cwd: webRepo, agentDir: null } as any);
      return file;
    };
    const live = (name: string, agent: string, persistent: boolean, toolAllowlist: string | null, extra: Record<string, unknown> = {}) =>
      runningMap.set(name, { ...makeChild(dir), id: name, name, agent, persistent, cwd: webRepo, sessionFile: loadout(name, agent, !persistent, toolAllowlist), ...extra });
    const closed = (name: string, agent: string, autoExit: boolean, toolAllowlist: string | null) =>
      registerName(provider.registryDir, name, { sessionFile: loadout(name, agent, autoExit, toolAllowlist), sessionId: `${name}-session`, lastOrder: 1 });
    runningMap.set("api", provider);
    live("web", "repo", true, null);
    live("review-web", "reviewer", false, "read,grep,find,ls,safe_bash", { review: { id: "rv-1", child: "web", sha: "abc" } });
    live("helper-web", "helper", false, null);
    live("look-web", "scout", true, "read,grep,find,ls");
    closed("deploy", "ops", false, null);
    closed("review-deploy", "reviewer", true, "read,grep,find,ls,safe_bash");
    closed("worker-web", "worker", true, null);
    try {
      const reports = [
        "Status: done\nContract changes: internal: subagent_review gets an optional sha param; no other repo acts",
        "Status: done\nContract changes: none outside this repo",
        "Status: done\nContract changes: No change crosses the repo boundary",
        "Status: done\nContract changes: GET /v2/odds now returns `price` as a string",
        "Status: done\nContract changes: InternalOddsV2 event drops the price field; app repo must remove its parser dependency.",
      ];
      reports.forEach((report, i) => queueReport(provider.sessionFile, { v: 2, re: `wo-${i + 1}`, state: "report", report, aborted: false, fields: parseReportFields(report) }));
      deliverPendingReport(provider);
      const messages = sentMessages.map(({ message }) => message);
      assert.equal(messages.length, 5);
      assert.deepEqual(messages.map((message) => !!message.details.fields.contractChanges), [true, false, true, true, true]);
      for (const message of messages.slice(0, 3)) {
        assert.doesNotMatch(message.content, /Candidate consumers/, message.content);
        assert.equal(message.details.consumers, undefined);
        // The card still shows what changed, without a relay prompt.
        const card = plain(renderer(message, { expanded: false }, theme).render(160)).split("\n").map((line) => line.trim());
        assert.ok(!card.some((line) => /⇄|relay verbatim/.test(line)), card.join("\n"));
        // `none outside …` is dropped as `none` when parsed: no contract block at all.
        const contract = message.details.fields.contractChanges;
        if (contract) assert.equal(card[card.indexOf("Contract changes · internal, nothing to relay") + 1], contract, card.join("\n"));
      }
      assert.deepEqual(messages[3].details.consumers, ["web", "deploy"], "not a reviewer, an auto-exit or a read-only child");
      const card = plain(renderer(messages[3], { expanded: false }, theme).render(160)).split("\n").map((line) => line.trim());
      assert.equal(card[card.indexOf("⇄ Contract changes · relay verbatim to web, deploy") + 1], "GET /v2/odds now returns `price` as a string");
      // rv-9: an identifier that starts with "Internal" is a cross-repo change: note and relay prompt.
      assert.deepEqual(messages[4].details.consumers, ["web", "deploy"]);
      assert.match(messages[4].content, /Candidate consumers \(other repos, this session\): web/);
      const odds = plain(renderer(messages[4], { expanded: false }, theme).render(160)).split("\n").map((line) => line.trim());
      assert.equal(odds[odds.indexOf("⇄ Contract changes · relay verbatim to web, deploy") + 1], "InternalOddsV2 event drops the price field; app repo must remove its parser dependency.");
      assert.match(messages[3].content, new RegExp(`Candidate consumers \\(other repos, this session\\): web \\(live, ${webRepo}\\), deploy \\(closed, ${webRepo}\\)\\.`));
    } finally {
      runningMap.clear();
    }
  }));

  it("adds no relay note when the contract change says it stays internal", withFakeTmux(async (dir) => {
    const { queueReport } = await import("../pi-extension/subagents/reports.ts");
    const { parseReportFields } = await import("../pi-extension/subagents/child-report.ts");
    const runningMap = runningSubagents as Map<string, any>;
    const { api, sentMessages, startSession } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    startSession();
    const provider = { ...makeChild(dir), cwd: join(dir, "api") };
    mkdirSync(provider.cwd);
    runningMap.set("c1", provider);
    runningMap.set("c2", { ...makeChild(dir), id: "c2", name: "web", cwd: dir });
    try {
      const internal = "Status: done\nContract changes: Internal only: the parser type changed, no API or schema change\nVerification: npm test";
      queueReport(provider.sessionFile, { v: 2, re: "wo-1", state: "report", report: internal, aborted: false, fields: parseReportFields(internal) });
      deliverPendingReport(provider);
      const [message] = sentMessages.map(({ message }) => message);
      assert.equal(message.content, `Sub-agent "api" [${provider.cwd}] reports on wo-1 [done · contract changes]:\n\n${internal}`);
      assert.equal(message.details.consumers, undefined);
    } finally {
      runningMap.clear();
    }
  }));

  it("names at most 5 candidate consumers in the relay note, then +N more", async () => {
    const { contractRelayNote, isInternalContract } = await import("../pi-extension/subagents/reports.ts");
    const consumers = Array.from({ length: 7 }, (_, i) => ({ name: `c${i}`, cwd: `/src/c${i}`, closed: i === 6 }));
    const note = contractRelayNote(consumers).split("\n");
    assert.equal(note.length, 3);
    assert.equal(note[1], "Candidate consumers (other repos, this session): c0 (live, /src/c0), c1 (live, /src/c1), c2 (live, /src/c2), c3 (live, /src/c3), c4 (live, /src/c4), +2 more.");
    for (const text of ["internal: renamed a private type", "INTERNAL : renamed it", "none outside this repo", "Internal only: renamed a private type", "internal changes to the parser", "internal, no API change", "internal.", "No change crosses the repo boundary"]) assert.ok(isInternalContract(text), text);
    for (const text of ["GET /v2/odds now returns price as a string", "Added an internal field to the public API", "InternalOddsV2 event drops the price field; app repo must remove its parser dependency.", "internal_api renamed `odds` to `price`", "internal-events topic drops `v`", "internal.OddsEvent drops `price`", "internals of /odds changed", "none outsiders", "no change crossesX"]) assert.ok(!isInternalContract(text), text);
  });
});
