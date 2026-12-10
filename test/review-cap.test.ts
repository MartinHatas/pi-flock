// RB-1: the review round cap (`/flock review rounds`, config review.maxRounds) and the reviewer's focus lines.
import { createMockExtensionApi, until } from "./helpers.ts";
import { child, commit, fixture, lead, registryDir, repo, strip } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { join } from "node:path";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { deliverPendingReport, setOrderState } from "../pi-extension/subagents/orders.ts";
import { queueReport } from "../pi-extension/subagents/reports.ts";
import { parseReportFields } from "../pi-extension/subagents/child-report.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { runningSubagents, statusConfig } from "../pi-extension/subagents/state.ts";
import { completionMessage } from "../pi-extension/subagents/watch.ts";
import { reviewGate, reviewHoldsClose, reviewNow, reviewStatus } from "../pi-extension/subagents/review.ts";
import { flockCompletions } from "../pi-extension/subagents/flock-command.ts";
import { reviewSwitch } from "../pi-extension/subagents/flock-dashboard.ts";

const CAP = (n: number, max: number | string) => `Review cap reached (${n}/${max} rounds): merge on green tests; /flock review api to review anyway.`;

/** A done report with a Verification line. */
const verified = (sha: string, re: string) => {
  const text = `Status: done\nChanges: x\nVerification: npm test green (621 pass)\nBranch/commit: pi-intent/x@${sha}\nContract changes: none`;
  return { v: 2 as const, re, state: "report" as const, report: text, aborted: false, fields: parseReportFields(text) };
};

function setup(mode: "ask" | "auto" | "always", maxRounds = 1) {
  const pi = lead({ ui: true });
  const { cwd, base, sha } = repo();
  const api = child("api", cwd, base);
  runningSubagents.set("api", api);
  reviewGate.mode = mode;
  reviewGate.maxRounds = maxRounds;
  const tool = pi.registeredTools.find((item) => item.name === "subagent_review");
  let order = 0;
  /** A done report on a new commit (the first one on the repo's own `sha`), as a new order. */
  const deliver = (at = order ? commit(cwd, `fix-${order}.ts`) : sha) => {
    const re = `wo-${++order}`;
    setOrderState(api, re, "accepted", "Goal: fix");
    queueReport(api.sessionFile, verified(at, re));
    deliverPendingReport(api);
    api.lastReport = { re, status: "done", chip: "done", text: verified(at, re).report };
    return at;
  };
  /** Report and start its review the mode's way: the dialog's Enter, the lead's subagent_review, or always. */
  const reviewed = async () => {
    const launched = pi.launches.length;
    const sent = pi.contents().length;
    const asked = pi.dialogs.length;
    deliver();
    if (mode === "ask") {
      await until(() => pi.dialogs.length === asked + 1, "the dialog");
      pi.keys.push("\r");
    }
    await until(() => pi.contents().length === sent + 1, "the report");
    if (mode === "auto") await tool.execute("call", { name: "api" });
    await until(() => pi.launches.length === launched + 1, "the reviewer");
  };
  /** The latest reviewer returns `summary`. */
  const verdict = (summary: string) => {
    const index = pi.launches.length - 1;
    const reviewer: any = { id: `r${index}`, name: "review-api", task: "", surface: "", startTime: 0, sessionFile: join(fixture.root, `r${index}.jsonl`), registryDir: registryDir(), review: pi.launches[index].review, interactive: false, statusState: createStatusState({ startTimeMs: 0 }) };
    completionMessage(reviewer, { name: "review-api", task: "", summary, exitCode: 0, elapsed: 1 });
  };
  return { ...pi, cwd, api, deliver, reviewed, verdict };
}

const BLOCK = "- Finding: P1, cache never invalidated, api.ts:12\n- Merge verdict: BLOCK";

describe("round cap", () => {
  for (const mode of ["ask", "auto", "always"] as const) {
    it(`${mode}, default 1: round 1 BLOCK, then the fix report goes on with the cap trailer; no dialog, no lead decision, no reviewer`, async () => {
      const t = setup(mode);
      await t.reviewed();
      t.verdict(BLOCK);
      assert.equal(reviewHoldsClose(t.api), true, "BLOCK holds autoclose");
      const dialogs = t.dialogs.length;
      t.deliver();
      await until(() => t.contents().length === 2, "the fix report");
      assert.ok(t.contents()[1].endsWith(`\n\n${CAP(1, 1)}`), t.contents()[1]);
      assert.deepEqual(t.sentMessages[1].message.details.reviewChip, { phase: "skipped", text: "review cap" });
      assert.equal(t.dialogs.length, dialogs, "no dialog");
      assert.equal(t.launches.length, 1, "no reviewer");
      assert.equal(reviewStatus(t.api), "review cap");
      assert.equal(reviewHoldsClose(t.api), false, "the gate doesn't hold autoclose for it");
      if (mode === "auto") assert.match((await t.registeredTools.find((item) => item.name === "subagent_review").execute("call", { name: "api" })).content[0].text, /^No report of "api" waits for your review decision\./);
    });
  }

  it("cap 2 allows a second round; the third report is capped (2/2); round ≥ 2 reviews only the fixes", async () => {
    const t = setup("always", 2);
    await t.reviewed();
    assert.ok(t.launches[0].task.includes("round 1 of max 2"));
    t.verdict(BLOCK);
    await t.reviewed();
    const task = t.launches[1].task;
    assert.ok(task.includes("(review rv-2, round 2 of max 2)"), task);
    assert.ok(task.includes("Previous review rv-1 (round 1): BLOCK · 0 P0 · 1 P1"));
    assert.ok(task.includes("Review only these fixes and regressions they cause; don't open new areas."));
    t.verdict(BLOCK);
    t.deliver();
    await until(() => t.contents().length === 3, "report 3");
    assert.ok(t.contents()[2].endsWith(CAP(2, 2)), t.contents()[2]);
    assert.equal(t.launches.length, 2);
  });

  it("the loop ends on a clean verdict: the next report is round 1 again", async () => {
    const t = setup("always");
    await t.reviewed();
    t.verdict("- Finding: P2, naming\n- Merge verdict: OK with notes");
    await t.reviewed();
    assert.ok(t.launches[1].task.includes("round 1 of max 1"));
    assert.ok(!t.launches[1].task.includes("Previous review"));
  });

  it("the loop ends on a skip: the next report is round 1 again", async () => {
    const t = setup("ask", 2);
    await t.reviewed();
    t.verdict(BLOCK);
    t.deliver();
    await until(() => t.dialogs.length === 2, "round 2 asks");
    assert.match(t.dialogs[1][0], /round 2 \(last: BLOCK 1·P1\)/);
    t.keys.push("s");
    await until(() => t.contents().length === 2, "report 2");
    assert.match(t.contents()[1], /Review skipped by user\.$/);
    t.deliver();
    await until(() => t.dialogs.length === 3, "report 3 asks");
    assert.match(t.dialogs[2][0], /· wo-3 · round 1\b(?! \(last)/);
  });

  it("the loop ends on a cap pass-over: the next feature report is reviewed again, as round 1", async () => {
    const t = setup("always");
    await t.reviewed();
    t.verdict(BLOCK);
    t.deliver();
    await until(() => t.contents().length === 2, "capped report");
    await t.reviewed();
    assert.equal(t.launches.length, 2);
    assert.ok(t.launches[1].task.includes("(review rv-2, round 1 of max 1)"), t.launches[1].task);
    assert.ok(!t.launches[1].task.includes("Previous review"));
  });

  it("unlimited never caps", async () => {
    const t = setup("always", Infinity);
    for (let round = 1; round <= 3; round++) {
      await t.reviewed();
      t.verdict(BLOCK);
    }
    assert.ok(t.launches[2].task.includes("round 3 of max unlimited"));
    assert.ok(!t.contents().some((text) => text.includes("Review cap reached")));
  });

  it("/flock review <child> ignores the cap", async () => {
    const t = setup("always");
    await t.reviewed();
    t.verdict(BLOCK);
    t.deliver();
    await until(() => t.contents().length === 2, "capped report");
    const result = await reviewNow(t.api);
    assert.equal(result.ok, true, result.text);
    assert.equal(t.launches.length, 2);
    assert.ok(t.launches[1].task.includes("round 1 of max 1"), "the cap pass-over ended the loop");
  });

  it("the reviewer task carries the round, the focus line and the child's verification", async () => {
    const t = setup("always");
    await t.reviewed();
    const task = t.launches[0].task;
    assert.ok(task.includes("(review rv-1, round 1 of max 1)."), task);
    assert.ok(task.includes("Major issues only (see your profile): P0/P1 for what breaks in normal use, at most 3 one-line P2 notes, no nits."));
    assert.ok(task.includes("The child's verification: npm test green (621 pass)"));
    assert.ok(task.includes("Don't re-run the full test suite the child already ran; run targeted test files for the code you check"));
    assert.ok(task.includes("BLOCK only with a P0 or P1"));
  });
});

describe("rv-11: only completed blocking reviews count", () => {
  /** Reviewer `index` (0-based launch) returns `summary`. */
  const finish = (t: ReturnType<typeof setup>, index: number, summary: string) => {
    const reviewer: any = { id: `r${index}`, name: "review-api", task: "", surface: "", startTime: 0, sessionFile: join(fixture.root, `r${index}.jsonl`), registryDir: registryDir(), review: t.launches[index].review, interactive: false, statusState: createStatusState({ startTimeMs: 0 }) };
    completionMessage(reviewer, { name: "review-api", task: "", summary, exitCode: 0, elapsed: 1 });
  };

  it("always, cap 1: a new sha while round 1 runs is round 1, not capped; after round 1 BLOCKs the fix report is capped", async () => {
    const t = setup("always");
    await t.reviewed();
    t.deliver();
    await until(() => t.contents().length === 2, "report 2");
    assert.doesNotMatch(t.contents()[1], /Review cap reached/);
    assert.equal(t.launches.length, 2, "reviewed: round 1 still runs, so this is fresh work");
    assert.ok(t.launches[1].task.includes("round 1 of max 1"), t.launches[1].task);
    finish(t, 0, BLOCK);
    t.deliver();
    await until(() => t.contents().length === 3, "the fix report");
    assert.ok(t.contents()[2].endsWith(CAP(1, 1)), t.contents()[2]);
    assert.equal(t.launches.length, 2);
  });

  /** Auto with a reviewer launch that waits for `release()`. */
  async function slowAuto() {
    const t = setup("auto");
    const releases: Array<() => void> = [];
    reviewGate.launch = (spec) => {
      t.launches.push(spec);
      return new Promise((resolve) => releases.push(() => resolve(spec.name)));
    };
    const tool = t.registeredTools.find((item) => item.name === "subagent_review");
    const review = async (params: Record<string, unknown> = {}) => (await tool.execute("call", { name: "api", ...params })).content[0].text as string;
    t.deliver();
    await until(() => t.contents().length === 1, "report 1");
    const first = review();
    await until(() => t.launches.length === 1, "rv-1 launching");
    // The second report arrives while rv-1 is still starting: fresh work, round 1, the lead decides.
    t.deliver();
    await until(() => t.contents().length === 2, "report 2");
    assert.match(t.contents()[1], /Review gate auto: /);
    releases[0]();
    await first;
    return { t, review, releases };
  }

  it("auto: the second report queued before rv-1 started is reviewed as round 1 while rv-1 runs", async () => {
    const { t, review, releases } = await slowAuto();
    const second = review();
    await until(() => t.launches.length === 2, "rv-2");
    releases[1]();
    assert.match(await second, /^Review rv-2 of "api" wo-2 .* started/);
    assert.ok(t.launches[1].task.includes("round 1 of max 1"), t.launches[1].task);
  });

  it("auto: once rv-1 BLOCKs, subagent_review refuses the over-cap report with the cap text and launches nothing", async () => {
    const { t, review } = await slowAuto();
    finish(t, 0, BLOCK);
    assert.equal(await review(), CAP(1, 1));
    assert.equal(t.launches.length, 1, "no reviewer");
    assert.ok(!t.launches.some((spec) => spec.task.includes("round 2 of max 1")));
    assert.equal(reviewStatus(t.api), "review cap");
    assert.match(await review(), /^No report of "api" waits for your review decision\./, "decided: the cap passed it over");
  });
});

describe("the rounds setting", () => {
  function boot(branch: any[]) {
    const pi = createMockExtensionApi();
    let active = ["subagent"];
    const entries: any[] = [];
    const notes: string[] = [];
    pi.api.getActiveTools = () => active;
    pi.api.setActiveTools = (names: string[]) => { active = names; };
    pi.api.appendEntry = (customType: string, data: any) => entries.push({ customType, data });
    (subagentsModule as any).default(pi.api);
    const ctx = { hasUI: true, ui: { notify: (text: string) => notes.push(text), setWidget() {}, setStatus() {} }, sessionManager: { getBranch: () => branch, getEntries: () => [], getSessionId: () => "s-1" } };
    pi.fire("session_start", {}, ctx);
    const flock = (args: string) => pi.registeredCommands.find((c) => c.name === "flock").handler(args, ctx);
    return { entries, notes, flock };
  }

  it("/flock review rounds sets and persists it with the mode; bad values are refused", async () => {
    const lead = boot([]);
    assert.equal(reviewGate.maxRounds, 1, "default 1");
    await lead.flock("review rounds 2");
    assert.equal(reviewGate.maxRounds, 2);
    assert.deepEqual(lead.entries.at(-1), { customType: "flock-settings", data: { v: 1, session: "s-1", delegate: true, autospawn: false, autoclose: false, review: "ask", rounds: 2, recap: true } });
    await lead.flock("review rounds unlimited");
    assert.equal(reviewGate.maxRounds, Infinity);
    assert.deepEqual([lead.entries.at(-1).data.review, lead.entries.at(-1).data.rounds], ["ask", "unlimited"]);
    await lead.flock("review always");
    assert.deepEqual([lead.entries.at(-1).data.review, lead.entries.at(-1).data.rounds], ["always", "unlimited"], "a mode change keeps the rounds");
    for (const bad of ["0", "1.5", "lots"]) {
      await lead.flock(`review rounds ${bad}`);
      assert.match(lead.notes.at(-1)!, /^Review rounds: unlimited\. \/flock review rounds <n\|unlimited>/);
    }
    assert.equal(reviewGate.maxRounds, Infinity);
    assert.equal(lead.entries.length, 3);
  });

  it("restores it from the session; old entries and new sessions get the config default", () => {
    boot([{ type: "custom", customType: "flock-review", data: { mode: "auto", v: 2, rounds: 3 } }]);
    assert.deepEqual([reviewGate.mode, reviewGate.maxRounds], ["auto", 3]);
    boot([{ type: "custom", customType: "flock-review", data: { mode: "auto", v: 2, rounds: "unlimited" } }]);
    assert.equal(reviewGate.maxRounds, Infinity);
    boot([{ type: "custom", customType: "flock-review", data: { mode: "auto", v: 2 } }]);
    assert.equal(reviewGate.maxRounds, 1, "an old entry loads the default");
    const saved = statusConfig.reviewMaxRounds;
    try {
      statusConfig.reviewMaxRounds = 4;
      boot([]);
      assert.equal(reviewGate.maxRounds, 4, "config.json review.maxRounds");
      boot([{ type: "custom", customType: "flock-review", data: { mode: "ask", v: 2 } }]);
      assert.equal(reviewGate.maxRounds, 4);
    } finally {
      statusConfig.reviewMaxRounds = saved;
    }
  });

  it("Tab completes rounds; the switches show the cap after a gate that is on", () => {
    const state = { children: [], flockOn: true, autoSpawn: false, reviewMode: "ask" as const, reviewRounds: 1 };
    assert.ok(flockCompletions("review ", state, () => [])!.some((item) => item.label === "rounds"));
    assert.deepEqual(flockCompletions("review rounds ", state, () => [])!.map((item) => item.value), ["review rounds 1", "review rounds 2", "review rounds 3", "review rounds unlimited"]);
    assert.deepEqual(flockCompletions("review rounds u", state, () => [])!.map((item) => item.label), ["unlimited"]);
    assert.equal(strip(reviewSwitch("ask", 1)), "ask ×1");
    assert.equal(strip(reviewSwitch("always", Infinity)), "always ×∞");
    assert.equal(strip(reviewSwitch("off", 2)), "off");
  });
});
