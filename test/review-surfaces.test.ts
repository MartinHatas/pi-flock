// RG-2 surfaces: the panel nests a reviewer under its child and carries the review chip; review? and BLOCK feed
// attention; the dashboard lists each child's reviews and acts on them; the legend's Reviews block.
import { until } from "./helpers.ts";
import { child, fixture, lead, registryDir, report, repo, strip } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { join } from "node:path";
import { deliverPendingReport, setOrderState } from "../pi-extension/subagents/orders.ts";
import { queueReport } from "../pi-extension/subagents/reports.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { runningSubagents } from "../pi-extension/subagents/state.ts";
import { dashboardView, legendLines, renderFlockPanelLines } from "../pi-extension/subagents/panel.ts";
import { completionMessage } from "../pi-extension/subagents/watch.ts";
import { reviewGate } from "../pi-extension/subagents/review.ts";
import { FlockDashboard, urgency } from "../pi-extension/subagents/flock-dashboard.ts";
import { PALETTE, REVIEW_PALETTE } from "../pi-extension/subagents/palette.ts";

const panel = { flockOn: true, autoSpawn: false, reviewMode: "always" };
/** A reviewer the gate launched for `spec` (launches[i]), live in the panel. */
const reviewer = (spec: any, startTime = Date.now() - 41_000): any => ({
  id: spec.name, name: spec.name, agent: "reviewer", task: "", surface: "%9", startTime, interactive: false, persistent: false,
  sessionFile: join(fixture.root, `${spec.review.id}.jsonl`), registryDir: registryDir(), cwd: spec.cwd, review: spec.review, statusState: createStatusState({ startTimeMs: startTime }),
});

async function reviewing() {
  const pi = lead();
  const { cwd, base, sha } = repo();
  const api = child("api", cwd, base);
  reviewGate.mode = "always";
  queueReport(api.sessionFile, report(sha));
  deliverPendingReport(api);
  await until(() => pi.contents().length === 1, "the report");
  const rv = reviewer(pi.launches[0]);
  runningSubagents.set("api", api);
  runningSubagents.set(rv.id, rv);
  return { ...pi, api, rv, sha, phases: new Map([[api.surface, "done"], [rv.surface, "working"]]) };
}

describe("panel", () => {
  it("nests the reviewer under its child, which carries the review chip; the header counts children only", async () => {
    const { api, rv, phases } = await reviewing();
    const raw = renderFlockPanelLines([api, rv], 120, phases, panel);
    const lines = strip(raw.join("\n")).split("\n");
    const row = lines.findIndex((line) => line.includes(" api "));
    assert.ok(row > 0, lines.join("\n"));
    assert.match(lines[row], /ready to close · \/flock → c to close ◉ reviewing rv-1 │$/);
    assert.match(lines[row + 1], /^│   ↳ \S rv-1 reviewing 41s · gpt-6\.2-sol +│$/);
    assert.ok(!lines.some((line) => line.includes("review-api")), "no top-level reviewer row");
    // DX-3: the report api sent is unread.
    assert.match(lines[0], /· 1 ready to close · • 1 unread ─/);
    assert.ok(raw.join("").includes(`${REVIEW_PALETTE.reviewing.ansi}◉ reviewing rv-1`), "the chip in its swatch");
    assert.ok(raw[0].includes(`review ${REVIEW_PALETTE.reviewing.ansi}always`), "the mode, coloured");
    // RN-1: a reviewer whose child is not live is one labelled row: `rv-1 of api`.
    assert.match(strip(renderFlockPanelLines([rv], 120, phases, panel).join("\n")), /│ \S rv-1 of api reviewing 41s · gpt-6\.2-sol +│/);
  });

  it("review? and BLOCK feed the bottom hint; attention orders question > approval > review? > BLOCK > reported > failed > done", async () => {
    const { api, rv, phases, launches } = await reviewing();
    completionMessage(rv, { name: rv.name, task: "", summary: "- Finding: P0, cache never invalidated\n- Finding: P1, no test\n- Finding: P1, naming\n- Merge verdict: BLOCK", exitCode: 0, elapsed: 1 });
    runningSubagents.delete(rv.id);
    assert.equal(launches.length, 1);
    const hint = (agents: any[], phaseMap = phases) => strip(renderFlockPanelLines(agents, 120, phaseMap, panel).at(-1)!);
    assert.match(hint([api]), /^╰ ✗ api review BLOCK 1·P0 2·P1 · send the findings: \/flock then m ─+╯$/);
    assert.match(strip(renderFlockPanelLines([api], 120, phases, panel).join("\n")), /ready to close · \/flock → c to close ✗ BLOCK 1·P0 2·P1/);
    // A fix order sent: nothing to do until its report.
    setOrderState(api, "wo-2", "queued", "Goal: fix");
    assert.match(hint([api]), /^╰ ✓ api is ready to close/);
    const rank = (attention: any) => urgency({ attention, questions: attention === "question" ? [{ id: "q-1", audience: "user" }] : [] });
    const order = ["question", "approval", "decision", "block", "reported", "failed", "done"].map(rank);
    assert.deepEqual(order, [...order].sort((a, b) => b - a));
    assert.equal(new Set(order).size, order.length);
  });

  it("a held decision is attention: amber `◆ review?`, the hint says where to decide", async () => {
    const pi = lead({ ui: true });
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    reviewGate.mode = "ask";
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => pi.dialogs.length === 1, "the dialog");
    const phases = new Map([[api.surface, "working"]]);
    const raw = renderFlockPanelLines([api], 120, phases, panel);
    assert.match(strip(raw.at(-1)!), /^╰ ◆ api waits for your review decision · \/fl then f ─+╯$/);
    assert.ok(raw.join("").includes(`${REVIEW_PALETTE.decision.ansi}◆ review?`));
    const view = dashboardView([api], panel as any, phases);
    assert.equal(view.children[0].attention, "decision");
    // f on it: the decision dialog (which waits under the dashboard).
    const picks: any[] = [];
    const dash = new FlockDashboard({ terminal: { rows: 40 }, requestRender() {} }, () => view, (pick) => picks.push(pick));
    assert.ok(dash.render(120).some((line) => line.includes(`${PALETTE.question.ansi}\x1b[1;7m f decide `)), "f is the next step");
    dash.handleInput("f");
    assert.deepEqual(picks, [{ action: "decide", name: "api" }]);
  });
});

describe("dashboard", () => {
  it("child detail lists each review round in its timeline; ↓ picks a line; Enter focuses a running reviewer or scrolls to a done verdict", async () => {
    const t = await reviewing();
    const phases = t.phases;
    let view = dashboardView([t.api, t.rv], panel as any, phases);
    assert.deepEqual(view.children.map((item) => item.name), ["api"], "the reviewer is nested");
    const api = view.children[0];
    assert.equal(api.reviews!.length, 1);
    assert.match(strip(api.reviews![0].line), new RegExp(`^rv-1 r1 @${t.sha.slice(0, 7)} ◉ reviewing · gpt-6\\.2-sol · \\d+s$`));
    assert.equal(api.reviews![0].running, "review-api");
    const picks: any[] = [];
    const dash = new FlockDashboard({ terminal: { rows: 40 }, requestRender() {} }, () => view, (pick) => picks.push(pick), "api");
    let screen = dash.render(140).map(strip);
    assert.ok(screen.some((line) => /│ +◆ \S+ rv-1 round 1 ◉ reviewing rv-1 · review-api · github-copilot\/gpt-6\.2-sol · running since/.test(line)), screen.join("\n"));
    dash.handleInput("\x1b[B"); // ↓ onto rv-1
    screen = dash.render(140).map(strip);
    assert.ok(screen.some((line) => /│ +› ↳ rv-1 r1/.test(line)), screen.join("\n"));
    assert.ok(screen.some((line) => line.includes("Enter reviewer pane")));
    dash.handleInput("\r");
    assert.deepEqual(picks.at(-1), { action: "focus", name: "review-api" });

    completionMessage(t.rv, { name: t.rv.name, task: "", summary: "- Finding: P1, missing test\n- Merge verdict: BLOCK", exitCode: 0, elapsed: 1 });
    view = dashboardView([t.api], panel as any, phases);
    assert.match(strip(view.children[0].reviews![0].line), /^rv-1 r1 @\w{7} ✗ BLOCK 1·P1 · gpt-6\.2-sol · 0s$/);
    screen = dash.render(140).map(strip);
    assert.ok(screen.some((line) => line.includes("Enter details")));
    dash.handleInput("\r");
    assert.deepEqual(picks.at(-1), { action: "focus", name: "review-api" }, "no pick: the details scroll instead");
    screen = dash.render(140).map(strip);
    assert.ok(screen.some((line) => /│ +◆ \S+ rv-1 round 1 ✗ BLOCK 1·P1 · P0 0 · P1 1 · review-api/.test(line)), screen.join("\n"));
    assert.ok(screen.some((line) => line.includes("Finding: P1, missing test")), "the reviewer's findings");
    dash.handleInput("\x1b[D"); // ← back to the list
    dash.handleInput("\x1b[A"); // back on the child
    dash.handleInput("r");
    assert.deepEqual(picks.at(-1), { action: "reviewNow", name: "api" });
  });

  it("the timeline shows the reviewer's full output", async () => {
    const t = await reviewing();
    completionMessage(t.rv, { name: t.rv.name, task: "", summary: "## Review\nAll good.\n- Finding: P2, naming\n- Merge verdict: OK", exitCode: 0, elapsed: 1 });
    const { timelineLines } = await import("../pi-extension/subagents/timeline.ts");
    const view = dashboardView([t.api], panel as any, t.phases);
    const lines = timelineLines(view.timeline!("api")!, 100).lines.map(strip);
    const at = lines.findIndex((line) => / rv-1 round 1 ✓ OK \+1 notes · P0 0 · P1 0 · review-api · github-copilot\/gpt-6\.2-sol · \d+s$/.test(line));
    assert.ok(at >= 0, lines.join("\n"));
    assert.deepEqual(lines.slice(at + 1, at + 3), ["    ## Review", "    All good."]);
  });
});

describe("legend", () => {
  it("has a Reviews block: each review state, the nested reviewer and the gate modes", () => {
    const lines = strip(legendLines().join("\n"));
    for (const part of ["Reviews", "◆ review?", "◇ lead deciding", "◉ reviewing", "✓ OK", "✗ BLOCK", "! review failed", "– review skipped", "↳ rv-2", "review off|ask|auto|always"]) assert.ok(lines.includes(part), part);
  });
});
