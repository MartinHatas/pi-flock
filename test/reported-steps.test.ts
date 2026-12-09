// RX-1: a reported child says who acts next (lead reading, waiting for next step, next order queued, local) and offers the user its actions.
import { createMockExtensionApi, createTestDir, fakeTmux, tmuxIdle } from "./helpers.ts";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { askLeadFor, askLeadText, deliverPendingReport, dropHandoffs, handleSubagentSteer, reportedStep, setOrderState } from "../pi-extension/subagents/orders.ts";
import { queueReport } from "../pi-extension/subagents/reports.ts";
import { reportGist, parseReportFields } from "../pi-extension/subagents/child-report.ts";
import { dashboardView, markReportedSteps, panelLineBudget, renderFlockPanelLines, widgetIcon, widgetState } from "../pi-extension/subagents/panel.ts";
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

beforeEach(() => {
  dir = createTestDir("pi-rx1-");
  tmux = fakeTmux({ pane: null, tmux: "/tmp/fake-tmux,1,0" });
  pi = createMockExtensionApi();
  (subagentsModule as any).default(pi.api);
  pi.startSession();
  pi.lead.holdRuns(); // a run a report starts goes on until settle()
  Date.now = () => 1_000_000;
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
    handleSubagentSteer({ name: api.name, kind: "info", message: "FYI: merged" });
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

  it("an info starts no turn: once the child read it, the child waits again", () => {
    const api = child();
    report(api);
    pi.lead.settle();
    handleSubagentSteer({ name: api.name, kind: "info", message: "FYI" });
    assert.equal(reportedStep(api), "queued");
    rmSync(`${api.sessionFile}.inbox.d`, { recursive: true, force: true });
    assert.equal(reportedStep(api), "waiting");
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
    assert.equal(api.autoCloseWait, undefined, "still reported: nothing changes");
    await tmuxIdle(); // one tick a second: each mark is written before the next
    markReportedSteps([api], new Map([[api.surface, "working"]]));
    assert.equal(api.autoCloseWait, "local");
    await tmuxIdle();
    markReportedSteps([api], reported(api));
    assert.equal(reportedStep(api), "local");
    assert.deepEqual(row(api), { status: "reported", attention: undefined, waiting: undefined });
    const state = widgetState(classifyStatus(api.statusState, 1_000_000), "reported", undefined, "local");
    assert.equal(widgetIcon(state, 0, false), widgetIcon(state, 700, false), "calm");
    await tmuxIdle();
    const marks = tmux.calls().filter((line) => line.includes("@pi-child-step"));
    assert.deepEqual(marks, [`set-option -p -t ${api.surface} @pi-child-step waiting`, `set-option -p -u -t ${api.surface} @pi-child-step`, `set-option -p -t ${api.surface} @pi-child-step local`]);
    // A new message from the lead takes over again.
    handleSubagentSteer({ name: api.name, kind: "order", message: "next" });
    assert.equal(reportedStep(api), "queued");
  });

  it("a done report is never made local: autoclose keeps following the A2-32 rules", () => {
    const api = child();
    report(api, "Status: done");
    pi.lead.settle();
    markReportedSteps([api], new Map([[api.surface, "working"]]));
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
    for (const [out, expected] of [["waiting", "waiting"], ["bogus", undefined], ["", undefined]] as const) {
      tmux.write(() => `echo "${out}"`);
      const step = await new Promise((resolve) => readChildStepMark("%1", resolve));
      assert.equal(step, expected, out);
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
});
