// RX-1: a reported child says who acts next (lead reading, waiting for next step, next order queued, local) and offers the user its actions.
import { createMockExtensionApi, createTestDir, fakeTmux, tmuxIdle } from "./helpers.ts";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { askLeadFor, askLeadText, deliverPendingReport, dropHandoffs, handleSubagentSteer, reportedStep, restoreReply, sendUserMessage, setOrderState } from "../pi-extension/subagents/orders.ts";
import { queueReport, queuedFiles, readReportSeq } from "../pi-extension/subagents/reports.ts";
import { drainInbox } from "../pi-extension/subagents/child-inbox.ts";
import { reportGist, parseReportFields } from "../pi-extension/subagents/child-report.ts";
import { dashboardView, legendLines, markReportedSteps, panelLineBudget, renderFlockPanelLines, widgetIcon, widgetState } from "../pi-extension/subagents/panel.ts";
import { FlockDashboard } from "../pi-extension/subagents/flock-dashboard.ts";
import { nextStep, readPhase } from "../pi-extension/subagents/child-phase.ts";
import { readChildStepMark } from "../pi-extension/subagents/tmux.ts";
import { classifyStatus, createStatusState } from "../pi-extension/subagents/status.ts";
import { live, runningSubagents } from "../pi-extension/subagents/state.ts";

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
const runningMap = runningSubagents as Map<string, any>;
const on = { flockOn: true, autoSpawn: false };

let dir = "";
let tmux: ReturnType<typeof fakeTmux>;
let pi: ReturnType<typeof createMockExtensionApi>;
let n = 0;
const savedNow = Date.now;
/** A real clock, moved forward by `skew` ms: report files and replies are ordered by time. */
let skew = 0;

beforeEach(() => {
  dir = createTestDir("pi-rx1-");
  tmux = fakeTmux({ pane: null, tmux: "/tmp/fake-tmux,1,0" });
  pi = createMockExtensionApi();
  (subagentsModule as any).default(pi.api);
  pi.startSession();
  pi.lead.holdRuns(); // a run a report starts goes on until settle()
  skew = 0;
  Date.now = () => savedNow() + skew;
});
afterEach(async () => {
  await tmuxIdle();
  Date.now = savedNow;
  runningMap.clear();
  dropHandoffs();
  live.ctx = null;
  tmux.restore();
  rmSync(dir, { recursive: true, force: true });
});

function child(): any {
  const name = `c${++n}`;
  const agent: any = {
    id: name, name, agent: "repo", task: "", surface: `%${n}`, startTime: 0, interactive: true, persistent: true,
    sessionFile: join(dir, `${name}.jsonl`), statusState: createStatusState({ startTimeMs: 0 }), orders: new Map(), idSeq: { order: 1, message: 0 },
  };
  runningMap.set(agent.id, agent);
  setOrderState(agent, "wo-1", "accepted");
  return agent;
}
const PARTIAL = "Status: partial\nChanges: the api half\nOpen questions: v1 or v2 of the schema?\nBranch/commit: none";
function report(agent: any, text = PARTIAL, re = "wo-1") {
  queueReport(agent.sessionFile, { v: 2, re, state: "report", report: text, aborted: false, fields: parseReportFields(text) } as any);
  deliverPendingReport(agent);
}
const reported = (agent: any) => new Map([[agent.surface, "reported"]]);
const row = (agent: any) => {
  const view = dashboardView([agent], on, reported(agent));
  const item = view.children[0];
  return { status: strip(item.status), attention: item.attention, waiting: item.waiting };
};

describe("reported steps (RX-1)", () => {
  it("report delivered, the lead's run on it in progress: `lead reading`, blue ◇, no pulse, not attention", () => {
    const api = child();
    report(api);
    assert.equal(api.autoCloseWait, "lead-run");
    assert.equal(reportedStep(api), "reading");
    assert.deepEqual(row(api), { status: "lead reading", attention: undefined, waiting: undefined });
    const state = widgetState(classifyStatus(api.statusState, 1_000_000), "reported", undefined, "reading");
    assert.equal(strip(widgetIcon(state, 0, false)), "◇");
    assert.equal(widgetIcon(state, 0, false), widgetIcon(state, 700, false), "no pulse");
  });

  it("a report still on its way to a busy lead reads `lead reading` too", () => {
    const api = child();
    pi.lead.start(); // the lead is busy: the report waits
    queueReport(api.sessionFile, { v: 2, re: "wo-1", state: "report", report: PARTIAL, aborted: false, fields: parseReportFields(PARTIAL) } as any);
    assert.equal(reportedStep(api), "reading");
  });

  it("the lead's run settled without sending it anything: `waiting for next step`, pulses, attention, with its actions", () => {
    const api = child();
    report(api);
    pi.lead.settle();
    assert.equal(api.autoCloseWait, undefined);
    assert.equal(reportedStep(api), "waiting");
    assert.deepEqual(row(api), { status: "waiting for next step", attention: "reported", waiting: { head: "reported partial on order 1", gist: "v1 or v2 of the schema?" } });
    const state = widgetState(classifyStatus(api.statusState, 1_000_000), "reported", undefined, "waiting");
    assert.notEqual(widgetIcon(state, 0, false), widgetIcon(state, 700, false), "pulses");
    const lines = renderFlockPanelLines([api], 160, reported(api), on).map(strip);
    assert.ok(lines.some((line) => /↳ ✋ reported partial on order 1, the lead didn't reply: "v1 or v2 of the schema\?" · \/flock → m order · c close · Enter pane · n ask lead/.test(line)), lines.join("\n"));
    assert.match(lines.at(-1)!, /^╰ ✋ c\d+ reported partial on order 1 — the lead didn't reply · \/flock: m order · c close · Enter pane · n ask lead ─+╯$/);
  });

  it("status done with a lead message queued for it: `next order queued`, not attention", () => {
    const api = child();
    report(api, "Status: done\nChanges: all");
    pi.lead.settle();
    assert.equal(reportedStep(api), "queued", "a done report reads reported only while its inbox has something");
    handleSubagentSteer({ name: api.name, kind: "order", message: "one more fix" });
    assert.equal(reportedStep(api), "queued");
    assert.deepEqual(row(api), { status: "next order queued", attention: undefined, waiting: undefined });
  });

  it("no parseable Status line: the label says so, whatever the step", () => {
    const api = child();
    report(api, "I changed the handler and ran the tests.");
    assert.equal(row(api).status, "lead reading · no status line");
    pi.lead.settle();
    assert.deepEqual(row(api), { status: "waiting for next step · no status line", attention: "reported", waiting: { head: "reported on order 1 · no status line", gist: "I changed the handler and ran the tests." } });
  });

  for (const kind of ["order", "answer", "cancel"] as const) {
    it(`a ${kind} sent to it clears waiting`, () => {
      const api = child();
      report(api);
      pi.lead.settle();
      assert.equal(reportedStep(api), "waiting");
      const sent = handleSubagentSteer({ name: api.name, kind, message: kind === "cancel" ? "" : "next", ...(kind === "cancel" ? { re: "wo-1" } : {}) });
      assert.equal((sent.details as any).error, undefined);
      assert.equal(reportedStep(api), "queued");
      assert.equal(row(api).attention, undefined);
    });
  }

  it("an info parks it, read or not; an info behind an order on its way leaves it queued", () => {
    const api = child();
    report(api);
    pi.lead.settle();
    handleSubagentSteer({ name: api.name, kind: "info", message: "FYI" });
    assert.equal(reportedStep(api), "parked");
    rmSync(`${api.sessionFile}.inbox.d`, { recursive: true, force: true });
    assert.equal(reportedStep(api), "parked");
    const web = child();
    report(web);
    handleSubagentSteer({ name: web.name, kind: "order", message: "next" });
    handleSubagentSteer({ name: web.name, kind: "info", message: "FYI" });
    pi.lead.settle();
    assert.equal(reportedStep(web), "queued");
  });

  it("closing it leaves no row to wait on", () => {
    const api = child();
    report(api);
    pi.lead.settle();
    runningMap.delete(api.id); // what the pane watcher does once the pane is gone
    assert.deepEqual(dashboardView([...runningMap.values()], on, reported(api)).children, []);
  });

  it("a turn the user types in its pane makes it local: plain `reported`, calm, not attention; the pane is marked", async () => {
    const api = child();
    report(api);
    pi.lead.settle();
    markReportedSteps([api], reported(api));
    assert.equal(api.reply, undefined, "still reported: nothing changes");
    await tmuxIdle(); // one tick a second: each mark is written before the next
    markReportedSteps([api], new Map([[api.surface, "working"]]));
    assert.equal(api.reply?.kind, "local");
    await tmuxIdle();
    markReportedSteps([api], reported(api));
    assert.equal(reportedStep(api), "local");
    assert.deepEqual(row(api), { status: "reported", attention: undefined, waiting: undefined });
    const state = widgetState(classifyStatus(api.statusState, 1_000_000), "reported", undefined, "local");
    assert.equal(widgetIcon(state, 0, false), widgetIcon(state, 700, false), "calm");
    await tmuxIdle();
    const marks = tmux.calls().filter((line) => line.includes("@pi-child-step"));
    const s = api.surface;
    assert.deepEqual(marks, [
      `set-option -p -t ${s} @pi-child-step waiting ; set-option -p -t ${s} @pi-child-step-text `,
      `set-option -p -u -t ${s} @pi-child-step ; set-option -p -u -t ${s} @pi-child-step-text`,
      `set-option -p -t ${s} @pi-child-step local ; set-option -p -t ${s} @pi-child-step-text `,
    ]);
    // A new message from the lead takes over again.
    handleSubagentSteer({ name: api.name, kind: "order", message: "next" });
    assert.equal(reportedStep(api), "queued");
  });

  it("a done report is never made local: autoclose keeps following the A2-32 rules", () => {
    const api = child();
    report(api, "Status: done");
    pi.lead.settle();
    markReportedSteps([api], new Map([[api.surface, "working"]]));
    assert.equal(api.reply, undefined);
    assert.equal(api.autoCloseWait, undefined);
  });

  it("`n` asks the lead once: one steer that starts a turn; the child reads `lead reading` until that run settles", () => {
    const api = child();
    report(api);
    pi.lead.settle();
    const before = pi.sentMessages.length;
    assert.equal(askLeadFor(api, "reported"), true);
    assert.equal(askLeadFor(api, "reported"), false, "pressed twice while the lead runs");
    const sent = pi.sentMessages.slice(before);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].message.customType, "flock_ask_lead");
    assert.equal(sent[0].message.content, `"${api.name}" waits for your next step on wo-1 (partial: v1 or v2 of the schema?). Reply with an order, answer, or close it.`);
    assert.deepEqual(sent[0].options, { triggerTurn: true, deliverAs: "steer" });
    assert.equal(row(api).status, "lead reading");
    pi.lead.settle();
    assert.equal(reportedStep(api), "waiting", "the lead didn't reply again: the user can ask again");
    assert.equal(askLeadFor(api, "working"), false, "only a reported child");
  });

  it("the live kiwi case: a blocked follow-up typed in its pane, the lead answers with an info and settles: parked, not waiting", async () => {
    const ops = child();
    report(ops, "Status: partial");
    pi.lead.settle();
    // The user types in its pane; the turn ends in a Status line and goes to the lead as a follow-up report.
    markReportedSteps([ops], new Map([[ops.surface, "working"]]));
    assert.equal(ops.reply?.kind, "local");
    const blocked = "Status: blocked\nChanges: none\nOpen questions: is the 0.0.70 order still wanted?";
    queueReport(ops.sessionFile, { v: 2, re: "wo-1", state: "report", report: blocked, aborted: false, fields: parseReportFields(blocked), followUp: true } as any);
    deliverPendingReport(ops);
    assert.equal(reportedStep(ops), "reading", "a new report resets the step");
    const info = "Correct call: that 0.0.70 order was stale, don't run it.\nAfter 08:00 you'll get a new order.";
    handleSubagentSteer({ name: ops.name, kind: "info", message: info });
    pi.lead.settle();
    rmSync(`${ops.sessionFile}.inbox.d`, { recursive: true, force: true }); // the child read the info
    assert.equal(reportedStep(ops), "parked");
    assert.deepEqual(row(ops), { status: "parked", attention: undefined, waiting: undefined });
    const state = widgetState(classifyStatus(ops.statusState, 1_000_000), "reported", undefined, "parked");
    assert.equal(strip(widgetIcon(state, 0, false)), "◌");
    assert.equal(widgetIcon(state, 0, false), widgetIcon(state, 700, false), "no pulse");
    const lines = renderFlockPanelLines([ops], 140, reported(ops), on).map(strip);
    assert.ok(lines.some((line) => /^│   ↳ parked by lead: "Correct call: that 0\.0\.70 order was stale, don't run it\." · \/flock → m order · c close +│$/.test(line)), lines.join("\n"));
    assert.match(lines.at(-1)!, /^╰ \/flock to open the dashboard ─+╯$/, "nothing for the user");
    // Dashboard: the same line in its details, no banner, n unlit.
    const view = dashboardView([ops], on, reported(ops));
    let pick: any;
    const dash = new FlockDashboard({ terminal: { rows: 40 }, requestRender() {} }, () => view, (value) => { pick = value; });
    const text = dash.render(160).map(strip).join("\n");
    assert.match(text, /↳ parked by lead: "Correct call: that 0\.0\.70 order was stale, don't run it\." · m send order · c close/);
    assert.doesNotMatch(text, /the lead didn't reply/);
    dash.handleInput("n");
    assert.equal(pick, undefined);
    assert.equal(askLeadFor(ops, "reported"), false);
    // The card's mark carries the info's first line.
    markReportedSteps([ops], reported(ops));
    await tmuxIdle();
    assert.ok(tmux.calls().includes(`set-option -p -t ${ops.surface} @pi-child-step parked ; set-option -p -t ${ops.surface} @pi-child-step-text Correct call: that 0.0.70 order was stale, don't run it.`), tmux.calls().join("\n"));
    // Then an order: queued until the child takes it, then a normal working child.
    handleSubagentSteer({ name: ops.name, kind: "order", message: "Goal: deploy 0.0.71" });
    assert.equal(reportedStep(ops), "queued");
    assert.equal(dashboardView([ops], on, new Map([[ops.surface, "working"]])).children[0].attention, undefined);
    report(ops, PARTIAL, "wo-2");
    assert.equal(reportedStep(ops), "reading");
  });

  it("a local turn or an answer leaves parked; a dashboard info parks it too", () => {
    const api = child();
    report(api);
    pi.lead.settle();
    sendUserMessage({ name: api.name, kind: "info", message: "hold on" });
    assert.equal(reportedStep(api), "parked");
    markReportedSteps([api], new Map([[api.surface, "working"]]));
    assert.equal(reportedStep(api), "local");
    const web = child();
    report(web);
    handleSubagentSteer({ name: web.name, kind: "info", message: "hold on" });
    handleSubagentSteer({ name: web.name, kind: "answer", message: "v2" });
    assert.equal(reportedStep(web), "queued");
  });

  it("parked survives a lead reload from the lead's branch: the sends stamped with the latest report's number", () => {
    const report = (name: string, status: string, seq: number) => ({ type: "custom_message", customType: "subagent_report", content: `Sub-agent "${name}" reports on wo-1 [${status}]:\n\nStatus: ${status}`, details: { name, re: "wo-1", fields: { status }, seq } });
    const call = (id: string, message: string) => ({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name: "subagent_message", arguments: { name: "api", message, kind: "info" } }] } });
    const result = (id: string, details: any) => ({ type: "message", message: { role: "toolResult", toolCallId: id, toolName: "subagent_message", details: { name: "api", ...details } } });
    const restored = (branch: unknown[]) => {
      const api: any = { name: "api", sessionFile: join(dir, "api.jsonl") };
      restoreReply(api, branch);
      return [api.reply?.kind, api.reply?.text, api.unsure, api.autoCloseWait];
    };
    assert.deepEqual(restored([report("api", "blocked", 1), result("t1", { kind: "info", text: "don't run it", seq: 1 })]), ["info", "don't run it", undefined, undefined], "autoclose untouched");
    assert.deepEqual(restored([report("api", "blocked", 1), call("t1", "older lead: no text in details\nsecond"), result("t1", { kind: "info", seq: 1 })]), ["info", "older lead: no text in details", undefined, undefined]);
    assert.deepEqual(restored([report("api", "blocked", 1), { type: "custom_message", customType: "flock_user_message", details: { name: "api", kind: "info", text: "from the dashboard", seq: 1 } }]), ["info", "from the dashboard", undefined, undefined]);
    assert.deepEqual(restored([report("api", "blocked", 1), result("t1", { kind: "info", text: "x", seq: 1 }), result("t2", { kind: "order", seq: 1 })]), ["turn", undefined, undefined, undefined], "an order since");
    assert.deepEqual(restored([result("t1", { kind: "info", text: "x", seq: 0 }), report("api", "partial", 1)]), [undefined, undefined, true, undefined], "a report since: nothing established, calm");
    assert.deepEqual(restored([report("api", "blocked", 1), result("t1", { kind: "info", text: "x" })]), [undefined, undefined, true, undefined], "a send without a number proves nothing");
    assert.deepEqual(restored([report("web", "blocked", 1), result("t1", { kind: "info", text: "x", seq: 1 })].map((e: any) => e.customType ? e : { ...e, message: { ...e.message, details: { ...e.message.details, name: "web" } } })), [undefined, undefined, true, undefined], "another child");
    // The report itself comes back (not a done one: autoclose stays as before a reload).
    const api: any = { name: "api", sessionFile: join(dir, "api.jsonl") };
    restoreReply(api, [report("api", "blocked", 1)]);
    assert.deepEqual([api.lastReport?.status, api.lastReport?.re, api.lastReport?.text, api.reportSeq], ["blocked", "wo-1", "Status: blocked", 1]);
    restoreReply(api, [report("api", "done", 2)]);
    assert.equal(api.lastReport, undefined);
  });

  it("the card says `Parked by the lead · <info>`, calm; the legend lists parked", () => {
    assert.deepEqual(nextStep("reported", false, "parked", "don't run it"), { full: "Parked by the lead · don't run it", short: "parked by the lead", calm: true });
    assert.ok(legendLines().map(strip).some((line) => /^◌ parked +the lead answered its report with an info and no order/.test(line)));
  });

  it("the panel budget is unchanged: one guide line per waiting child, the panel stays in its lines", () => {
    const agents = Array.from({ length: 6 }, () => child());
    for (const agent of agents) report(agent);
    pi.lead.settle();
    const phases = new Map(agents.map((agent) => [agent.surface, "reported"]));
    for (const rows of [undefined, 12, 24, 40]) {
      const lines = renderFlockPanelLines(agents, 120, phases, on, rows);
      assert.ok(lines.length <= panelLineBudget(rows), `${rows} rows: ${lines.length}`);
    }
    const one = renderFlockPanelLines([agents[0]], 120, phases, on).map(strip);
    assert.equal(one.length, 4, "header, row, guide, hint: as before");
  });

  it("the dashboard shows a waiting banner with its actions, and `n` picks askLead only for a waiting child", () => {
    const api = child();
    report(api);
    pi.lead.settle();
    let view = dashboardView([api], on, reported(api));
    let pick: any;
    const dash = new FlockDashboard({ terminal: { rows: 40 }, requestRender() {} }, () => view, (value) => { pick = value; });
    const text = dash.render(140).map(strip).join("\n");
    assert.match(text, /✋ c\d+ reported partial on order 1 — the lead didn't reply/);
    assert.match(text, /v1 or v2 of the schema\?/);
    assert.match(text, /m send order · c close · Enter open pane · n ask lead/);
    assert.match(text, /n ask lead/);
    dash.handleInput("n");
    assert.deepEqual(pick, { action: "askLead", name: api.name });
    pick = undefined;
    report(api, PARTIAL, "wo-1");
    api.autoCloseWait = "lead-run";
    view = dashboardView([api], on, reported(api));
    dash.handleInput("n");
    assert.equal(pick, undefined, "unlit while the lead reads it");
  });

  it("old panes still read: a pre-RG-2 `review` phase is reported; a card without a mark keeps the reported step", async () => {
    assert.equal(widgetState(classifyStatus(createStatusState({ startTimeMs: 0 }), 0), readPhase("review"), undefined, "waiting"), "reported");
    assert.equal(nextStep("reported")?.full, "Reported · type here to continue, or /flock → Back to lead");
    assert.equal(nextStep("reported", false, "local")?.full, "Reported · type here to continue, or /flock → Back to lead");
    assert.deepEqual(nextStep("reported", false, "waiting"), { full: "Waiting for the lead's next step · type here to continue yourself, or /flock → Back to lead", short: "waiting for the lead · type to continue" });
    assert.deepEqual(nextStep("reported", false, "reading"), { full: "The lead is reading this report", short: "the lead is reading this report", calm: true });
    assert.equal(nextStep("done", false, "waiting")?.full, "Ready to close · /quit closes this pane, or /flock → Back to lead", "only a reported card");
    for (const [out, expected] of [["waiting\t", { step: "waiting", text: "" }], ["parked\tdon't run it", { step: "parked", text: "don't run it" }], ["bogus\t", undefined], ["", undefined]] as const) {
      tmux.write(() => `printf '%s\\n' "${out.replace("'", "")}"`);
      const mark = await new Promise((resolve) => readChildStepMark("%1", resolve));
      assert.deepEqual(mark, expected && { ...expected, text: expected.text.replace("'", "") }, out);
    }
  });

  it("the gist is the first Open questions line, else the first line besides Status; the lead's prompt names the rule", () => {
    assert.equal(reportGist(PARTIAL), "v1 or v2 of the schema?");
    assert.equal(reportGist("**Status:** blocked\n\n- **Changes:** none yet\nOpen questions: none"), "Changes: none yet");
    assert.equal(reportGist("Status: done"), undefined);
    assert.equal(askLeadText({ name: "api", lastReport: undefined }), `"api" waits for your next step. Reply with an order, answer, or close it.`);
    const tool = pi.registeredTools.find((item) => item.name === "subagent_message");
    assert.ok(tool.promptGuidelines.some((line: string) => line.startsWith("After a child's report that is not `Status: done`, give it its next step in the same turn")));
  });

  describe("rv-7: waiting only when the lead's run settled and nothing reached the child since the report", () => {
    /** The child takes its inbox the way subagent-done.ts does: drained, handed to its session, deleted. */
    const childReads = (agent: any) => drainInbox(agent.sessionFile, () => {});

    it("1: a fast info reply to a report the lead sees before its handoff is confirmed stays parked (live kiwi timing)", () => {
      const ops = child();
      report(ops, "Status: partial");
      pi.lead.settle();
      pi.lead.start(); // the lead is busy when the blocked follow-up arrives: it waits
      const blocked = "Status: blocked\nOpen questions: is the 0.0.70 order still wanted?";
      queueReport(ops.sessionFile, { v: 2, re: "wo-1", state: "report", report: blocked, aborted: false, fields: parseReportFields(blocked), followUp: true } as any);
      deliverPendingReport(ops);
      assert.equal(ops.lastReport.status, "partial", "not sent while the lead is busy");
      // The busy run settles: the report is sent while agent_settled handlers run, and Pi appends it only after them.
      const end = pi.lead.settleAsync();
      end();
      assert.ok(pi.lead.entries.some((entry: any) => entry.content?.includes("Status: blocked")), "the lead's run has the report");
      assert.equal(ops.lastReport.status, "partial", "not confirmed yet");
      // The lead answers at once with an info; the child reads it.
      handleSubagentSteer({ name: ops.name, kind: "info", message: "Correct call: that 0.0.70 order was stale, don't run it.\nLater." });
      childReads(ops);
      pi.lead.settle(); // confirms the report, then the run ends
      assert.equal(ops.lastReport.status, "blocked");
      assert.equal(reportedStep(ops), "parked");
      assert.deepEqual(row(ops), { status: "parked", attention: undefined, waiting: undefined });
      const lines = renderFlockPanelLines([ops], 140, reported(ops), on).map(strip);
      assert.ok(lines.some((line) => line.includes(`↳ parked by lead: "Correct call: that 0.0.70 order was stale, don't run it."`)), lines.join("\n"));
      handleSubagentSteer({ name: ops.name, kind: "order", message: "Goal: deploy 0.0.71" });
      assert.equal(reportedStep(ops), "queued");
    });

    it("2: an answer the child took without a new report stays calm, never waiting", () => {
      const api = child();
      report(api);
      pi.lead.settle();
      handleSubagentSteer({ name: api.name, kind: "answer", message: "v2", re: "q-1" });
      assert.equal(reportedStep(api), "queued");
      childReads(api);
      assert.notEqual(reportedStep(api), "waiting");
      assert.equal(row(api).attention, undefined);
    });

    it("3: a reload replays sends with the live precedence: an order beats a later or earlier info", () => {
      const sent = (kind: string, text?: string) => ({ type: "message", message: { role: "toolResult", toolCallId: kind, toolName: "subagent_message", details: { name: "", kind, ...(text ? { text } : {}) } } });
      const reportEntry = { type: "custom_message", customType: "subagent_report", details: { name: "", fields: { status: "blocked" } } };
      for (const sends of [["order", "info"], ["info", "order"]]) {
        // Live.
        const live1 = child();
        report(live1);
        pi.lead.settle();
        for (const kind of sends) handleSubagentSteer({ name: live1.name, kind, message: kind === "info" ? "hold on" : "Goal: next" });
        assert.equal(reportedStep(live1), "queued", `live ${sends}`);
        // Reload: the same branch, a fresh record of the child with its order still queued.
        const restored: any = { ...child(), lastReport: undefined };
        setOrderState(restored, "wo-2", "queued", "Goal: next");
        const name = (entry: any) => JSON.parse(JSON.stringify(entry).replaceAll('"name":""', `"name":"${restored.name}"`));
        restoreReply(restored, [reportEntry, ...sends.map((kind) => sent(kind, kind === "info" ? "hold on" : undefined))].map(name));
        assert.equal(reportedStep(restored), "queued", `reload ${sends}`);
      }
    });

    it("4: `n` whose lead run never starts frees itself: the child waits again and can be asked again", () => {
      const api = child();
      report(api);
      pi.lead.settle();
      pi.lead.failRuns(1);
      assert.equal(askLeadFor(api, "reported"), true);
      assert.equal(reportedStep(api), "reading");
      assert.equal(askLeadFor(api, "reported"), false, "no second send meanwhile");
      skew += 31_000; // no run took it up while the lead sat idle
      assert.equal(reportedStep(api), "waiting");
      assert.equal(askLeadFor(api, "reported"), true);
      assert.equal(pi.sentMessages.filter(({ message }: any) => message.customType === "flock_ask_lead").length, 2);
    });

    it("5: a turn typed while the lead reads the report makes it local after the lead settles", () => {
      const api = child();
      report(api);
      assert.equal(reportedStep(api), "reading");
      markReportedSteps([api], new Map([[api.surface, "working"]]));
      markReportedSteps([api], reported(api));
      pi.lead.settle();
      assert.equal(reportedStep(api), "local");
      assert.equal(row(api).attention, undefined);
    });
  });

  describe("rv-8: a causal report number decides which report a reply answers", () => {
    const childReads = (agent: any) => drainInbox(agent.sessionFile, () => {});
    /** A child's report while the lead is busy: it waits, then goes out while agent_settled runs and lands after it, unconfirmed. */
    function reportSeenNotConfirmed(agent: any, text: string, re = "wo-1") {
      pi.lead.start();
      queueReport(agent.sessionFile, { v: 2, re, state: "report", report: text, aborted: false, fields: parseReportFields(text), ...(re === "wo-1" ? { followUp: true } : {}) } as any);
      deliverPendingReport(agent);
      pi.lead.settleAsync()();
    }
    /** The lead reloads: the child comes back as a fresh record, rebuilt from the lead's session branch. */
    function reconnect(agent: any): any {
      const back: any = { id: agent.id, name: agent.name, agent: "repo", task: "", surface: agent.surface, startTime: 0, interactive: true, persistent: true, sessionFile: agent.sessionFile, statusState: createStatusState({ startTimeMs: 0 }), idSeq: agent.idSeq };
      restoreReply(back, pi.lead.entries);
      runningMap.set(back.id, back);
      return back;
    }

    it("a child numbers its terminal reports 1, 2, … in a file that outlives it; acks and notes carry none", () => {
      const file = join(dir, "numbered.jsonl");
      assert.equal(readReportSeq(file), 0);
      queueReport(file, { v: 2, re: "wo-1", state: "accepted" } as any);
      queueReport(file, { v: 2, re: "wo-1", state: "report", report: "Status: partial", aborted: false } as any);
      queueReport(file, { v: 2, re: "wo-1", state: "takeover", report: "x" } as any);
      queueReport(file, { v: 2, re: "wo-2", state: "report", report: "Status: done", aborted: false } as any);
      const payloads = queuedFiles(`${file}.reports`).map((path) => JSON.parse(readFileSync(path, "utf8")));
      assert.deepEqual(payloads.map((payload) => payload.seq), [undefined, 1, undefined, 2]);
      assert.equal(readReportSeq(file), 2, "a restarted child goes on from here");
    });

    it("1: an info to the next report is not hidden by the order the previous report got", () => {
      const ops = child();
      report(ops, "Status: partial");
      pi.lead.settle();
      handleSubagentSteer({ name: ops.name, kind: "order", message: "Goal: try 0.0.70" });
      childReads(ops);
      reportSeenNotConfirmed(ops, "Status: blocked\nOpen questions: stale?", "wo-2");
      handleSubagentSteer({ name: ops.name, kind: "info", message: "Correct call, don't run it." });
      childReads(ops);
      pi.lead.settle();
      assert.equal(ops.lastReport.status, "blocked");
      assert.equal(reportedStep(ops), "parked");
    });

    it("2: a reload keeps an info that reached the child before its follow-up report was handed off", () => {
      const ops = child();
      report(ops, "Status: partial");
      pi.lead.settle();
      pi.lead.start(); // busy: the follow-up waits on disk
      const blocked = "Status: blocked\nOpen questions: stale?";
      queueReport(ops.sessionFile, { v: 2, re: "wo-1", state: "report", report: blocked, aborted: false, fields: parseReportFields(blocked), followUp: true } as any);
      deliverPendingReport(ops);
      sendUserMessage({ name: ops.name, kind: "info", message: "hold on until 08:00" });
      childReads(ops);
      pi.lead.settle(); // the info note lands, then the report goes out
      pi.lead.settle(); // the run that took it ends: confirmed
      assert.equal(ops.lastReport.status, "blocked");
      assert.equal(reportedStep(ops), "parked", "live");
      const back = reconnect(ops);
      assert.equal(reportedStep(back), "parked", "after a reload");
      assert.equal(back.reply?.text, "hold on until 08:00");
    });

    it("3: after a reload with nothing established, a reported child is calm until a lead run settles; then a typed turn is local", () => {
      const api = child();
      report(api);
      pi.lead.settle();
      const back = reconnect(api);
      assert.notEqual(reportedStep(back), "waiting", "calm before any lead run settled");
      assert.equal(row(back).attention, undefined);
      assert.equal(back.lastReport?.status, "partial", "the report is restored from the lead's record");
      pi.lead.settle();
      assert.equal(reportedStep(back), "waiting");
      markReportedSteps([back], new Map([[back.surface, "working"]]));
      markReportedSteps([back], reported(back));
      assert.equal(reportedStep(back), "local");
    });

    it("4: a clock stepped backwards doesn't erase a newer reply", () => {
      const ops = child();
      report(ops, "Status: partial");
      pi.lead.settle();
      reportSeenNotConfirmed(ops, "Status: blocked");
      skew -= 60_000;
      handleSubagentSteer({ name: ops.name, kind: "info", message: "hold on" });
      childReads(ops);
      pi.lead.settle();
      assert.equal(ops.lastReport.status, "blocked");
      assert.equal(reportedStep(ops), "parked");
    });

    it("5: an `n` unresolved at a reload stays calm, and `n` works on that calm state", () => {
      const api = child();
      report(api);
      pi.lead.settle();
      pi.lead.holdRuns();
      assert.equal(askLeadFor(api, "reported"), true);
      const back = reconnect(api);
      assert.notEqual(reportedStep(back), "waiting");
      assert.equal(row(back).attention, undefined);
      assert.equal(askLeadFor(back, "reported"), true, "the user may ask again");
      assert.equal(reportedStep(back), "reading");
    });
  });
});
