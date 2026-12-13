// RC-1: once a blocking verdict's findings went back to the child (an order or answer sent after the verdict finished),
// its chip reads `↻ fixing rv-N · …`, calm, until its next report; history (reviews list, timeline) keeps `✗ BLOCK`.
import { until } from "./helpers.ts";
import { child, commit, fixture, lead, registryDir, report, repo, strip } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { join } from "node:path";
import { deliverPendingReport, handleSubagentSteer, restoreReply, setOrderState } from "../pi-extension/subagents/orders.ts";
import { queueReport } from "../pi-extension/subagents/reports.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { runningSubagents } from "../pi-extension/subagents/state.ts";
import { dashboardView, renderFlockPanelLines } from "../pi-extension/subagents/panel.ts";
import { completionMessage } from "../pi-extension/subagents/watch.ts";
import { forgetReviewStores, reviewGate, reviewHoldsClose, reviewState } from "../pi-extension/subagents/review.ts";
import { needsYou } from "../pi-extension/subagents/flock-dashboard.ts";
import { reviewCard } from "../pi-extension/subagents/child-phase.ts";
import { REVIEW_PALETTE } from "../pi-extension/subagents/palette.ts";

const panel = { flockOn: true, autoSpawn: false, reviewMode: "always" };
const BLOCK = "- Finding: P0, cache never invalidated\n- Finding: P1, no test\n- Finding: P1, naming\n- Merge verdict: BLOCK";

const realNow = Date.now;
/** The clock, moved forward by `skew` ms: a send after the verdict is later than its `doneAt`. */
let skew = 0;
beforeEach(() => { skew = 0; Date.now = () => realNow() + skew; });
afterEach(() => { Date.now = realNow; });

/** `api` reported done, its gate reviewer (rv-1) finished with `verdict`; `api` is live and done. */
async function verdict(summary = BLOCK) {
  const pi = lead();
  const { cwd, base, sha } = repo();
  const api = child("api", cwd, base);
  reviewGate.mode = "always";
  queueReport(api.sessionFile, report(sha));
  deliverPendingReport(api);
  await until(() => pi.contents().length === 1, "the report");
  const spec = pi.launches[0];
  const rv: any = {
    id: spec.name, name: spec.name, agent: "reviewer", task: "", surface: "%9", startTime: 0, interactive: false, persistent: false,
    sessionFile: join(fixture.root, "rv-1.jsonl"), registryDir: registryDir(), cwd, review: spec.review, statusState: createStatusState({ startTimeMs: 0 }),
  };
  runningSubagents.set("api", api);
  completionMessage(rv, { name: rv.name, task: "", summary, exitCode: 0, elapsed: 1 });
  skew += 1000;
  return { ...pi, api, cwd, sha, phases: new Map([[api.surface, "done"]]) };
}

const lines = (agent: any, phases: Map<string, string>) => renderFlockPanelLines([agent], 140, phases, panel);
const row = (raw: string[]) => strip(raw.find((line) => strip(line).includes(" api "))!);
const hint = (raw: string[]) => strip(raw.at(-1)!);

describe("RC-1 fixing chip", () => {
  it("BLOCK with nothing sent: red `✗ BLOCK`, attention and the bottom hint", async () => {
    const { api, phases } = await verdict();
    const raw = lines(api, phases);
    assert.match(row(raw), /ready to close · \/flock → c to close ✗ BLOCK 1·P0 2·P1 /);
    assert.ok(raw.join("").includes(`${REVIEW_PALETTE.block.ansi}✗ BLOCK 1·P0 2·P1`));
    assert.match(hint(raw), /^╰ ✗ api review BLOCK 1·P0 2·P1 · send the findings: \/flock then m ─+╯$/);
    const view = dashboardView([api], panel as any, phases);
    assert.equal(view.children[0].attention, "block");
    assert.ok(needsYou(view.children[0]), "Home lists it");
  });

  it("a fix order after the verdict: `↻ fixing rv-1 · 1 P0 2 P1`, blue, no attention or pulse; history keeps BLOCK; close still held", async () => {
    const { api, phases } = await verdict();
    handleSubagentSteer({ name: "api", kind: "order", message: "Goal: fix rv-1's findings" });
    phases.set(api.surface, "working");
    const raw = lines(api, phases);
    assert.match(row(raw), /↻ fixing rv-1 · 1 P0 2 P1 +│$/);
    assert.ok(raw.join("").includes(`${REVIEW_PALETTE.fixing.ansi}↻ fixing rv-1 · 1 P0 2 P1`), "in the fixing swatch");
    assert.ok(!raw.join("").includes(REVIEW_PALETTE.block.ansi), "nothing red");
    assert.ok(!raw.join("").includes("\x1b[1;7m"), "no pulse");
    assert.doesNotMatch(hint(raw), /BLOCK|send the findings/);

    const view = dashboardView([api], panel as any, phases);
    const item = view.children[0];
    assert.equal(item.attention, undefined);
    assert.ok(!needsYou(item), "not on Home's Needs you");
    assert.equal(strip(item.reviewChip!), "↻ fixing rv-1 · 1 P0 2 P1");
    assert.match(strip(item.status), /↻ fixing rv-1 · 1 P0 2 P1$/);
    // History: the review list and the timeline keep the verdict.
    assert.match(strip(item.reviews![0].line), /^rv-1 r1 @\w{7} ✗ BLOCK 1·P0 2·P1 · /);
    const { timelineLines } = await import("../pi-extension/subagents/timeline.ts");
    const timeline = timelineLines(view.timeline!("api")!, 120).lines.map(strip);
    assert.ok(timeline.some((line) => /rv-1 round 1 ✗ BLOCK 1·P0 2·P1/.test(line)), timeline.join("\n"));
    assert.ok(!timeline.some((line) => line.includes("fixing")));
    // Autoclose unchanged: the BLOCK still holds the close.
    assert.equal(reviewHoldsClose(api), true);
  });

  it("an answer after the verdict is a fix too", async () => {
    const { api } = await verdict();
    handleSubagentSteer({ name: "api", kind: "answer", message: "fix the cache first" });
    assert.equal(reviewState(api)?.phase, "fixing");
  });

  it("an info alone is not: still BLOCK and attention; a turn after it is", async () => {
    const { api, phases } = await verdict();
    handleSubagentSteer({ name: "api", kind: "info", message: "FYI: rv-1 is in" });
    assert.equal(reviewState(api)?.text, "BLOCK 1·P0 2·P1");
    assert.equal(dashboardView([api], panel as any, phases).children[0].attention, "block");
    handleSubagentSteer({ name: "api", kind: "order", message: "Goal: fix rv-1's findings" });
    assert.equal(reviewState(api)?.phase, "fixing");
  });

  it("RB-2: an order saved as fixing nothing is no fix; the one naming rv-1 is", async () => {
    const { api } = await verdict();
    handleSubagentSteer({ name: "api", kind: "order", message: "## Goal\nTG-5 test stability.\n\n## Findings\n- rv-1 P1 cache" });
    assert.equal(reviewState(api)?.phase, "block", "unrelated order: still BLOCK");
    handleSubagentSteer({ name: "api", kind: "order", message: "## Goal\nFix rv-1's findings." });
    assert.equal(reviewState(api)?.phase, "fixing");
  });

  it("RB-2: an open order from before the link (no `fixes` saved) keeps the send-time rule", async () => {
    const { api } = await verdict();
    setOrderState(api, "wo-2", "accepted", "Goal: fix"); // no `fixes` key
    api.reply = { kind: "turn", seq: 1, at: Date.now() };
    assert.equal(reviewState(api)?.phase, "fixing");
  });

  it("a turn sent before the verdict finished is not a fix", async () => {
    const { api } = await verdict();
    api.reply = { kind: "turn", seq: 1, at: Date.now() - 5000 };
    assert.equal(reviewState(api)?.phase, "block");
  });

  for (const [rounds, next] of [[1, "review cap"], [2, "reviewing rv-2"]] as const) {
    it(`the child's next report hands back to the normal flow (${rounds} round${rounds > 1 ? "s" : ""}: ${next})`, async () => {
      const { api, cwd, contents } = await verdict();
      reviewGate.maxRounds = rounds;
      // RB-2: the fix order names the review in its Goal.
      handleSubagentSteer({ name: "api", kind: "order", message: "Goal: fix rv-1's findings" });
      assert.equal(reviewState(api)?.phase, "fixing");
      const fixed = commit(cwd, "fix.ts");
      queueReport(api.sessionFile, report(fixed, "done", "wo-2"));
      deliverPendingReport(api);
      await until(() => contents().length === 2 && reviewState(api)?.text === next, `the fix report: ${next}`);
      assert.equal(api.reply, undefined, "the report cleared the reply");
    });
  }

  it("a non-blocking report after the fix order reads BLOCK again (its own report, no fix in flight)", async () => {
    const { api, sha, contents } = await verdict();
    handleSubagentSteer({ name: "api", kind: "order", message: "Goal: fix" });
    queueReport(api.sessionFile, report(sha, "blocked", "wo-2"));
    deliverPendingReport(api);
    await until(() => contents().length === 2, "the blocked report");
    assert.equal(reviewState(api)?.phase, "block");
  });

  it("OK with notes and a P1 behaves like BLOCK", async () => {
    const { api } = await verdict("- Finding: P1, no test\n- Merge verdict: OK with notes");
    assert.equal(reviewState(api)?.text, "OK with notes 1·P1");
    assert.equal(reviewState(api)?.phase, "block");
    handleSubagentSteer({ name: "api", kind: "order", message: "Goal: add the test rv-1 asks for" });
    assert.deepEqual([reviewState(api)?.phase, reviewState(api)?.text], ["fixing", "fixing rv-1 · 1 P1"]);
  });

  it("the card reads `↻ FIXING rv-1`, the border `↻ FIXING`", async () => {
    const { api } = await verdict();
    const blocked = reviewState(api)!;
    assert.equal(reviewCard(blocked)?.next.short, "BLOCK — fix order expected");
    handleSubagentSteer({ name: "api", kind: "order", message: "Goal: fix rv-1's findings" });
    const card = reviewCard(reviewState(api)!)!;
    assert.equal(`${card.swatch.glyph} ${card.title}`, "↻ FIXING rv-1");
    assert.equal(card.next.full, "Fixing rv-1 · its findings (1 P0 2 P1) were sent back; the next report decides");
    assert.equal(card.next.short, "fixing rv-1 · findings sent back");
    assert.equal(card.swatch.ansi, REVIEW_PALETTE.fixing.ansi);
    assert.equal(reviewCard({ phase: "fixing", text: "fixing rv-4" })?.next.full, "Fixing rv-4 · its findings were sent back; the next report decides");
  });

  it("survives /reload: rebuilt from reviews.json and the lead's branch", async () => {
    const { api, phases } = await verdict();
    const doneAt = reviewState(api)!.record!.doneAt!;
    const sent = (offset: number, kind = "order") => ({
      type: "message", timestamp: new Date(doneAt + offset).toISOString(),
      message: { role: "toolResult", toolCallId: `t${offset}`, toolName: "subagent_message", details: { name: "api", kind, seq: 1, ...(kind === "info" ? { text: "x" } : {}) } },
    });
    const reportEntry = { type: "custom_message", customType: "subagent_report", details: { name: "api", re: "wo-1", fields: { status: "done" }, seq: 1 } };
    const reloaded = (branch: unknown[]) => {
      forgetReviewStores();
      const fresh: any = { ...api, reply: undefined, reportSeq: undefined, lastReport: undefined, orders: undefined };
      restoreReply(fresh, branch);
      return fresh;
    };
    const fixing = reloaded([reportEntry, sent(2000)]);
    assert.equal(strip(dashboardView([fixing], panel as any, phases).children[0].reviewChip!), "↻ fixing rv-1 · 1 P0 2 P1");
    assert.equal(reviewState(reloaded([reportEntry, sent(-2000)]))?.phase, "block", "sent before the verdict");
    assert.equal(reviewState(reloaded([reportEntry, sent(2000, "info")]))?.phase, "block", "an info");
    // A flock_user_message note (dashboard `m`) carries its time in the entry too.
    const note = { type: "custom_message", customType: "flock_user_message", timestamp: new Date(doneAt + 2000).toISOString(), details: { name: "api", kind: "order", seq: 1 } };
    assert.equal(reviewState(reloaded([reportEntry, note]))?.phase, "fixing");
    assert.equal(reviewState(reloaded([reportEntry, { ...note, timestamp: undefined }]))?.phase, "block", "no time known: not a fix");
  });
});
