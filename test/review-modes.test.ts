// Review gate modes off | ask | auto | always (RG-2) and the lead's subagent_review tool in auto.
import { until } from "./helpers.ts";
import { child, commit, fixture, lead, registryDir, report, repo } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { join } from "node:path";
import { deliverPendingReport, setOrderState } from "../pi-extension/subagents/orders.ts";
import { queuedFiles, queueReport } from "../pi-extension/subagents/reports.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { runningSubagents } from "../pi-extension/subagents/state.ts";
import { isFinished } from "../pi-extension/subagents/panel.ts";
import { completionMessage } from "../pi-extension/subagents/watch.ts";
import { forgetReviewStores, recordState, reviewGate, reviewHoldsClose, reviewStatus, reviewTrigger } from "../pi-extension/subagents/review.ts";
import { PALETTE, REVIEW_PALETTE } from "../pi-extension/subagents/palette.ts";
import { childPhase, readPhase } from "../pi-extension/subagents/child-phase.ts";
import { WIDGET_PHASE } from "../pi-extension/subagents/panel.ts";

/** The lead with the gate in `mode` and `api` (live, done order wo-1 reported) on a two-commit branch. */
function setup(mode: "off" | "ask" | "auto" | "always", opts: { ui?: boolean } = {}) {
  const pi = lead(opts);
  const { cwd, base, sha } = repo();
  const api = child("api", cwd, base);
  runningSubagents.set("api", api);
  reviewGate.mode = mode;
  const tool = pi.registeredTools.find((item) => item.name === "subagent_review");
  const review = async (params: Record<string, unknown>) => {
    const result = await tool.execute("call", { name: "api", ...params });
    return { text: result.content[0].text as string, details: result.details };
  };
  const deliver = async (at = sha, re = "wo-1") => {
    queueReport(api.sessionFile, report(at, "done", re));
    deliverPendingReport(api);
  };
  return { ...pi, cwd, base, sha, api, tool, review, deliver };
}

describe("off", () => {
  it("does nothing on a done report: no hold, no dialog, no hint; /flock review still works", async () => {
    const t = setup("off", { ui: true });
    await t.deliver();
    await until(() => t.contents().length === 1, "the report");
    assert.doesNotMatch(t.contents()[0], /Review/);
    assert.equal(t.dialogs.length, 0);
    assert.equal(t.launches.length, 0);
    assert.equal(reviewStatus(t.api), undefined);
    assert.equal(typeof reviewTrigger(t.api, report(t.sha), false), "object", "nothing recorded: the commit can still be reviewed");
  });
});

describe("auto: the lead decides", () => {
  it("delivers the report at once with the hint line; nothing held, no dialog, no reviewer; the row shows lead deciding", async () => {
    const t = setup("auto", { ui: true });
    await t.deliver();
    await until(() => t.contents().length === 1, "the report");
    const hint = `Review gate auto: 2 commits · 2 files +2 −0 @${t.sha.slice(0, 7)}; call subagent_review({name:"api"}) to review, or subagent_review({name:"api", skip:true, reason:"…"}).`;
    assert.ok(t.contents()[0].endsWith(`\n\n${hint}`), t.contents()[0]);
    assert.equal(t.sentMessages[0].message.details.review, hint);
    assert.equal(queuedFiles(`${t.api.sessionFile}.reports`).length, 0, "delivered, not held");
    assert.equal(t.dialogs.length, 0);
    assert.equal(t.launches.length, 0);
    assert.equal(reviewStatus(t.api), "lead deciding");
    assert.equal(reviewTrigger(t.api, report(t.sha), false), "commit already reviewed", "a second report of the commit shares the decision");
  });

  it("subagent_review({name}) starts the review through the gate's path: one per commit, rv id, decision saved", async () => {
    const t = setup("auto");
    await t.deliver();
    await until(() => t.contents().length === 1, "the report");
    const first = await t.review({ note: "check the cache" });
    assert.match(first.text, new RegExp(`^Review rv-1 of "api" wo-1 @${t.sha.slice(0, 7)} started \\(review-api\\)`));
    assert.deepEqual([first.details.id, first.details.sha, first.details.reviewer], ["rv-1", t.sha, "review-api"]);
    assert.equal(t.launches.length, 1);
    assert.deepEqual(t.launches[0].review, { id: "rv-1", child: "api", re: "wo-1", sha: t.sha });
    assert.ok(t.launches[0].task.includes("Focus from the user: check the cache"));
    assert.equal(reviewStatus(t.api), "reviewing rv-1");
    // Called again: the report is decided, nothing waits; no second reviewer.
    const again = await t.review({});
    assert.equal(again.text, 'No report of "api" waits for your review decision. To review it anyway, ask the user to run /flock review api.');
    assert.equal(t.launches.length, 1);
    // The lead's run settling now records nothing more: the decision is made.
    t.lead.settle();
    assert.equal(reviewStatus(t.api), "reviewing rv-1");
    // A restart re-reads the decision.
    forgetReviewStores();
    assert.equal(reviewStatus(t.api), "reviewing rv-1");
  });

  it("skip needs a reason and records it; a settled run without a decision records `lead: no review`", async () => {
    const t = setup("auto");
    await t.deliver();
    await until(() => t.contents().length === 1, "the report");
    assert.match((await t.review({ skip: true })).text, /^A skip needs a reason/);
    const skipped = await t.review({ skip: true, reason: "docs only" });
    assert.equal(skipped.text, `Review of "api" @${t.sha.slice(0, 7)} skipped: docs only.`);
    assert.deepEqual([skipped.details.skipped, skipped.details.reason], [true, "docs only"]);
    assert.equal(t.launches.length, 0);
    assert.equal(reviewHoldsClose(t.api), false);
    assert.equal(reviewStatus(t.api), "lead skipped: docs only");
    assert.match((await t.review({ skip: true, reason: "again" })).text, /^No report of "api" waits for your review decision\./);

    // The next report: the lead's run settles without deciding.
    const next = commit(t.cwd, "c.ts");
    setOrderState(t.api, "wo-2", "accepted", "Goal: more");
    await t.deliver(next, "wo-2");
    await until(() => t.contents().length === 2, "report 2");
    assert.equal(reviewStatus(t.api), "lead deciding");
    t.lead.settle();
    assert.equal(reviewStatus(t.api), "lead: no review");
    assert.equal(reviewHoldsClose(t.api), false);
    forgetReviewStores();
    const store = JSON.parse((await import("node:fs")).readFileSync(join(registryDir(), "reviews.json"), "utf8"));
    assert.deepEqual(Object.values(store.decisions).map((decision: any) => [decision.lead, decision.reason]), [["skip", "docs only"], ["none", undefined]]);
  });

  it("autoclose waits for the lead's decision", async () => {
    const t = setup("auto");
    t.lead.start(); // the lead is busy: the report waits, then starts the next run, which stays busy
    await t.deliver();
    t.lead.holdRuns();
    t.lead.settle();
    await until(() => t.contents().length === 1, "the report");
    await until(() => t.api.lastReport?.status === "done", "applied");
    assert.equal(isFinished(t.api, "done"), false, "the lead decides first");
    t.lead.settle();
    assert.equal(isFinished(t.api, "done"), true, "`lead: no review` lets it close");
  });

  it("falls back to ask after three rounds", async () => {
    const t = setup("auto", { ui: true });
    for (let round = 1; round <= 3; round++) {
      const sha = commit(t.cwd, `fix-${round}.ts`);
      setOrderState(t.api, `wo-${round}`, "accepted", "Goal: fix");
      await t.deliver(sha, `wo-${round}`);
      await until(() => t.contents().length === round, `report ${round}`);
      await t.review({});
      const reviewer: any = { id: `r${round}`, name: "review-api", task: "", surface: "", startTime: 0, sessionFile: join(fixture.root, `r${round}.jsonl`), registryDir: registryDir(), review: t.launches[round - 1].review, interactive: false, statusState: createStatusState({ startTimeMs: 0 }) };
      completionMessage(reviewer, { name: "review-api", task: "", summary: "- Finding: P1, still broken\n- Merge verdict: BLOCK", exitCode: 0, elapsed: 1 });
    }
    assert.equal(t.dialogs.length, 0);
    const fourth = commit(t.cwd, "fix-4.ts");
    setOrderState(t.api, "wo-4", "accepted", "Goal: fix");
    await t.deliver(fourth, "wo-4");
    await until(() => t.dialogs.length === 1, "round 4 asks the user");
    assert.match(t.dialogs[0][0], /REVIEW\? · api · wo-4 · round 4 \(last: BLOCK 1·P1\) · auto paused/);
    // rv-6: while round 4 waits for the user, the lead can't start a reviewer on it or on the BLOCKed round 3.
    for (const params of [{}, { skip: true, reason: "x" }]) {
      assert.equal((await t.review(params)).text, 'The report of "api" waits for the user\'s review decision in the lead pane; it is not yours to decide. To review it anyway, ask the user to run /flock review api.');
    }
    assert.equal(t.launches.length, 3, "no reviewer launched");
    t.keys.push("s");
    await until(() => t.contents().length === 4, "report 4");
    assert.match(t.contents()[3], /Review skipped by user\.$/);
  });
});

describe("subagent_review outside auto", () => {
  for (const mode of ["off", "ask", "always"] as const) {
    it(`refuses in ${mode}, saying why`, async () => {
      const t = setup(mode);
      const result = await t.review({});
      assert.match(result.text, new RegExp(`^subagent_review decides only reports in review gate auto, or ones the user hands you with the dialog's l; the gate is ${mode} .* To review it anyway, ask the user to run /flock review api\\.$`));
      assert.equal(t.launches.length, 0);
    });
  }

  it("is active (and its guidelines sent) only while the gate is auto", async () => {
    const { createMockExtensionApi } = await import("./helpers.ts");
    const subagentsModule = await import("../pi-extension/subagents/index.ts");
    const pi = createMockExtensionApi();
    let active = ["subagent"];
    pi.api.getActiveTools = () => active;
    pi.api.setActiveTools = (names: string[]) => { active = names; };
    pi.api.appendEntry = () => {};
    (subagentsModule as any).default(pi.api);
    const ctx = { hasUI: true, ui: { notify() {}, setWidget() {}, setStatus() {} }, sessionManager: { getBranch: () => [], getEntries: () => [] } };
    pi.fire("session_start", {}, ctx);
    const flock = (args: string) => pi.registeredCommands.find((c) => c.name === "flock").handler(args, ctx);
    const tool = pi.registeredTools.find((item) => item.name === "subagent_review");
    assert.equal(tool.defaultActive, false);
    assert.ok(tool.promptGuidelines.some((line: string) => /docs, typos or formatting/.test(line)));
    assert.ok(tool.promptGuidelines.some((line: string) => /[Nn]ever spawn a raw `subagent` reviewer/.test(line)));
    assert.equal(active.includes("subagent_review"), false, "ask by default");
    await flock("review auto");
    assert.equal(active.includes("subagent_review"), true);
    await flock("review always");
    assert.equal(active.includes("subagent_review"), false);
    await flock("review auto");
    await flock("off");
    assert.equal(active.includes("subagent_review"), false, "flock off: gate off");
  });
});

describe("vocabulary: `review` is only a reviewer's session", () => {
  it("the human phase is `reported` everywhere; a pane's old `review` reads as `reported`", () => {
    assert.ok(!("review" in PALETTE));
    assert.equal(PALETTE.reported.word, "reported");
    assert.equal(childPhase({ running: false, awaitingAnswer: false, reportStatus: "partial" }), "reported");
    assert.ok(!Object.values(WIDGET_PHASE).includes("review" as any));
    assert.equal(readPhase("review"), "reported");
    assert.equal(readPhase("done"), "done");
  });

  it("review states have one glyph, colour and word each, shared by every surface", () => {
    assert.deepEqual(Object.fromEntries(Object.entries(REVIEW_PALETTE).map(([phase, swatch]) => [phase, `${swatch.glyph} ${swatch.word}`])), {
      decision: "◆ review?", lead: "◇ lead deciding", reviewing: "◉ reviewing", ok: "✓ OK", block: "✗ BLOCK", failed: "! review failed", skipped: "– review skipped",
    });
    assert.equal(REVIEW_PALETTE.decision.ansi, PALETTE.question.ansi, "amber like every decision the user owes");
    const record = (extra: Record<string, unknown>) => ({ id: "rv-2", child: "api", sha: "abc", base: "", round: 2, state: "done" as const, ...extra });
    const chip = (extra: Record<string, unknown>) => { const state = recordState(record(extra) as any); return `${state.phase} ${state.text}`; };
    assert.equal(chip({ state: "running" }), "reviewing reviewing rv-2");
    assert.equal(chip({ verdict: "BLOCK", p0: 1, p1: 2 }), "block BLOCK 1·P0 2·P1");
    assert.equal(chip({ verdict: "OK with notes", p1: 1 }), "block OK with notes 1·P1", "any P1 is red");
    assert.equal(chip({ verdict: "OK" }), "ok OK");
    assert.equal(chip({ verdict: "OK with notes", p2: 2 }), "ok OK +2 notes");
    assert.equal(chip({ verdict: "unknown" }), "failed no verdict");
    assert.equal(chip({ state: "lost" }), "failed review failed");
  });
});
