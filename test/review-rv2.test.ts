// RG-2 review round rv-2: the lead decides the report it saw, a settled run decides what reached it, the reviewer gets
// the report's contract changes, mode switches end auto's pending decisions, nested reviewer rows stay in the panel budget.
import { until } from "./helpers.ts";
import { child, commit, lead, report, repo, strip } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deliverPendingReport, setOrderState } from "../pi-extension/subagents/orders.ts";
import { queueReport } from "../pi-extension/subagents/reports.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { runningSubagents } from "../pi-extension/subagents/state.ts";
import { isFinished, renderFlockPanelLines } from "../pi-extension/subagents/panel.ts";
import { reviewGate, reviewHoldsClose, reviewStatus } from "../pi-extension/subagents/review.ts";

const CONTRACT = "GET /odds adds field `v`";

function setup(opts: { ui?: boolean; tools?: string[] } = {}) {
  const pi = lead(opts);
  const { cwd, base, sha } = repo();
  const api = child("api", cwd, base);
  runningSubagents.set("api", api);
  const tool = pi.registeredTools.find((item) => item.name === "subagent_review");
  const review = async (params: Record<string, unknown> = {}) => (await tool.execute("call", { name: "api", ...params })).content[0].text as string;
  const flock = (args: string) => pi.registeredCommands.find((command) => command.name === "flock").handler(args, pi.lead.ctx);
  const deliver = (at: string, re = "wo-1") => {
    queueReport(api.sessionFile, report(at, "done", re));
    deliverPendingReport(api);
  };
  return { ...pi, mock: pi.api, cwd, base, sha, api, review, flock, deliver };
}

describe("rv-2 finding 1: the lead decides the report it saw", () => {
  it("auto, two reports: the lead sees A while B is still queued; subagent_review({name}) reviews A, never B", async () => {
    const t = setup();
    reviewGate.mode = "auto";
    t.lead.holdRuns(); // A starts a run that stays busy
    t.deliver(t.sha);
    await until(() => t.contents().length === 1, "A reaches the lead");
    const b = commit(t.cwd, "c.ts");
    setOrderState(t.api, "wo-2", "accepted", "Goal: more");
    t.deliver(b, "wo-2"); // decided by the gate, queued behind the busy run
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(t.contents().length, 1, "B is not in the lead's session");
    const text = await t.review();
    assert.match(text, new RegExp(`^Review rv-1 of "api" wo-1 @${t.sha.slice(0, 7)} started`));
    assert.equal(t.launches.length, 1);
    assert.equal(t.launches[0].review.sha, t.sha);
    // A skip now has nothing the lead has seen to skip: B is still queued.
    assert.match(await t.review({ skip: true, reason: "docs" }), /^The report of "api" @\w{7} that waits for your review decision hasn't reached you yet/);
    // The run ends; B reaches the lead in the next one and is its to decide.
    t.lead.settle();
    await until(() => t.api.lastReport?.re === "wo-2", "B reaches the lead's session");
    assert.match(await t.review({ skip: true, reason: "docs only" }), new RegExp(`^Review of "api" @${b.slice(0, 7)} skipped: docs only\\.`));
  });
});

describe("rv-2 finding 2: a settled run decides the reports it saw", () => {
  it("a report already in the session when the run settles, not yet confirmed, is recorded as lead: no review and autoclose goes on", async () => {
    const t = setup();
    reviewGate.mode = "auto";
    // Pi appends a turn-starting message when its run starts, after sendMessage returned: the send is not confirmed yet.
    const sent: any[] = [];
    t.mock.sendMessage = (message: any, options: any) => { t.sentMessages.push({ message, options }); sent.push(message); t.lead.start(); };
    t.deliver(t.sha);
    await until(() => sent.length === 1, "the report sent");
    assert.equal(t.api.lastReport, undefined, "not confirmed yet");
    // The run took it in, then settled.
    t.lead.entries.push({ type: "custom_message", customType: sent[0].customType, content: sent[0].content, display: true, details: sent[0].details });
    t.lead.settle();
    assert.equal(t.api.lastReport?.status, "done", "confirmed at the settle");
    assert.equal(reviewStatus(t.api), "lead: no review");
    assert.equal(reviewHoldsClose(t.api), false);
    assert.equal(isFinished(t.api, "done"), true);
  });
});

describe("rv-2 finding 3: the reviewer gets the report's contract changes", () => {
  it("auto: subagent_review's reviewer task carries the contract text", async () => {
    const t = setup();
    reviewGate.mode = "auto";
    t.deliver(t.sha);
    await until(() => t.contents().length === 1, "the report");
    await t.review();
    assert.ok(t.launches[0].task.includes(`Contract changes the child reported (check the diff matches them):\n${CONTRACT}`), t.launches[0].task);
  });

  it("dialog `l`: the lead's review carries the contract text too", async () => {
    const t = setup({ ui: true });
    reviewGate.mode = "ask";
    t.keys.push("l");
    t.deliver(t.sha);
    await until(() => t.contents().length === 1, "the report");
    await t.review();
    assert.ok(t.launches[0].task.includes(CONTRACT), t.launches[0].task);
  });
});

describe("rv-2 finding 4: pending auto work follows the mode", () => {
  it("auto → always: the waiting report is lead: no review (the tool stays for RB-2 record); → off: the tool refuses, nothing launches", async () => {
    const t = setup({ tools: ["subagent"] });
    await t.flock("review auto");
    assert.ok(t.active().includes("subagent_review"));
    t.deliver(t.sha);
    await until(() => t.contents().length === 1, "the report");
    assert.equal(reviewStatus(t.api), "lead deciding");
    await t.flock("review always");
    assert.ok(t.active().includes("subagent_review"), "RB-2: offered in always, for record");
    assert.equal(reviewStatus(t.api), "lead: no review");
    assert.equal(reviewHoldsClose(t.api), false, "autoclose released");
    await t.flock("review off");
    assert.match(await t.review(), /^subagent_review decides only reports in review gate auto, or ones the user hands you with the dialog's l; the gate is off/);
    assert.equal(t.launches.length, 0);
  });

  it("a report handed over with `l` stays the lead's after a switch to off", async () => {
    const t = setup({ ui: true, tools: ["subagent"] });
    t.keys.push("l");
    t.deliver(t.sha);
    await until(() => t.contents().length === 1, "the report");
    assert.ok(t.active().includes("subagent_review"), "offered for the handed-over report");
    await t.flock("review off");
    assert.ok(t.active().includes("subagent_review"));
    assert.equal(reviewStatus(t.api), "lead deciding");
    assert.match(await t.review(), /^Review rv-1 of "api" wo-1 @\w{7} started/);
    assert.ok(!t.active().includes("subagent_review"), "decided: no longer offered");
  });
});

describe("rv-2 finding 5: nested reviewer rows and the panel budget", () => {
  it("over budget, the urgent child's guide comes without its reviewer line: the panel never exceeds its lines", () => {
    lead();
    const { cwd, base } = repo();
    const agents: any[] = ["api", "web", "docs", "ops"].map((name, i) => child(name, cwd, base, { surface: `%${i + 1}` }));
    agents[0].questions = new Map([["q-1", { re: "wo-1", audience: "user", question: "v1 or v2?" }]]);
    const reviewer: any = { id: "rv", name: "review-api", agent: "reviewer", task: "", surface: "%9", startTime: Date.now(), interactive: false, persistent: false, sessionFile: "/x", review: { id: "rv-1", child: "api", sha: "abc" }, statusState: createStatusState({ startTimeMs: Date.now() }) };
    const phases = new Map([["%1", "question"], ["%2", "working"], ["%3", "working"], ["%4", "working"], ["%9", "working"]]);
    const lines = renderFlockPanelLines([...agents, reviewer], 100, phases, { flockOn: true, autoSpawn: false }, 15).map(strip);
    assert.ok(lines.length <= 5, lines.join("\n"));
    assert.ok(lines.some((line) => line.includes("asks YOU")), "the guide stays");
  });
});
