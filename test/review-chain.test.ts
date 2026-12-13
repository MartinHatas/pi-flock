// RB-2: the review round cap counts rounds per fix chain (a review and the orders naming it in their Goal), not per
// child. Replays the telegram session: an unrelated order reported between a BLOCK and its fix neither ends nor uses up
// the fix loop, and a review the lead ran itself (subagent_review record) counts as a round.
import { until } from "./helpers.ts";
import { commit, registryDir } from "./review-fixtures.ts";
import { BLOCK, CAP, setup, verified } from "./review-cap-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { childOrders, deliverPendingReport, handleSubagentSteer, setOrderState } from "../pi-extension/subagents/orders.ts";
import { queueReport } from "../pi-extension/subagents/reports.ts";
import { reviewGate, reviewRecord } from "../pi-extension/subagents/review.ts";

const OK = "- Merge verdict: OK";

/** The lead sends `message` as a new order (subagent_message), the child reports it done on a new commit. */
function order(t: ReturnType<typeof setup>, message: string) {
  const re = (handleSubagentSteer({ name: "api", kind: "order", message }).details as { messageId: string }).messageId;
  return {
    re,
    report: () => {
      const sha = commit(t.cwd, `${re}.ts`);
      queueReport(t.api.sessionFile, verified(sha, re));
      deliverPendingReport(t.api);
      t.api.lastReport = { re, status: "done", chip: "done", text: verified(sha, re).report };
      return sha;
    },
  };
}

const UNRELATED = "## Goal\nTG-2 test stability, plus one doc word.\n\n## Context\nrv-1's fixes landed in main.";

describe("RB-2 review rounds per fix chain", () => {
  it("an unrelated order between a BLOCK and its fix is round 1; the fix is round 2 and hits the cap", async () => {
    const t = setup("always");
    await t.reviewed(); // wo-1: A, rv-1
    t.verdict(BLOCK);
    const b = order(t, UNRELATED);
    const c = order(t, "## Goal\nFix rv-1's findings on wo-1.\n\n## Findings\n1. P1 cache");
    assert.equal(childOrders(t.api).get(b.re)?.fixes, null, "rv-1 only in its Context: not a fix");
    assert.equal(childOrders(t.api).get(c.re)?.fixes, "rv-1");
    b.report();
    await until(() => t.launches.length === 2, "B reviewed");
    assert.ok(t.launches[1].task.includes("(review rv-2, round 1 of max 1)"), t.launches[1].task);
    assert.ok(!t.launches[1].task.includes("Previous review"));
    t.verdict(OK);
    c.report();
    await until(() => t.contents().length === 3, "C's report");
    assert.ok(t.contents()[2].endsWith(CAP(1, 1)), t.contents()[2]);
    assert.equal(t.launches.length, 2, "no reviewer for the capped fix");
  });

  it("an outside review recorded with subagent_review record, then its fix: capped", async () => {
    const t = setup("ask");
    const tool = t.registeredTools.find((item: any) => item.name === "subagent_review");
    const a = order(t, "## Goal\nTG-5: act on Telegram input.");
    const sha = a.report();
    await until(() => t.dialogs.length === 1, "the dialog");
    t.keys.push("s"); // the gate's reviewer can't run: the user skips, the lead runs its own
    await until(() => t.contents().length === 1, "A's report");
    const recorded = await tool.execute("call", { name: "api", record: { sha: sha.slice(0, 7), verdict: "BLOCK", reviewer: "review-telegram-10", text: BLOCK } });
    assert.match(recorded.content[0].text, /^Recorded review rv-1 of "api" wo-2 @\w{7}: BLOCK · 0 P0 · 1 P1 \(round 1\)\. Name rv-1 in the Goal of the fix order: its report is round 2\.$/);
    const record = reviewRecord(registryDir(), "rv-1")!;
    assert.deepEqual({ state: record.state, source: record.source, re: record.re, sha: record.sha, p1: record.p1, reviewer: record.reviewer }, { state: "done", source: "lead", re: a.re, sha, p1: 1, reviewer: "review-telegram-10" });
    order(t, "## Goal\nTG-5 fix round: rv-1's findings.").report();
    await until(() => t.contents().length === 2, "the fix report");
    assert.ok(t.contents()[1].endsWith(CAP(1, 1)), t.contents()[1]);
    assert.equal(t.dialogs.length, 1, "no dialog for the capped fix");
  });

  it("a record needs sha and a verdict", async () => {
    const t = setup("always");
    const tool = t.registeredTools.find((item: any) => item.name === "subagent_review");
    const result = await tool.execute("call", { name: "api", record: { sha: "HEAD", verdict: "maybe" } });
    assert.match(result.content[0].text, /^A recorded review needs sha and verdict/);
  });

  it("maxRounds 2: an unrelated clean review between doesn't end the chain; round 2 reviewed, round 3 capped", async () => {
    const t = setup("always", 2);
    await t.reviewed(); // wo-1, rv-1
    t.verdict(BLOCK);
    order(t, UNRELATED).report();
    await until(() => t.launches.length === 2, "the unrelated order reviewed");
    t.verdict(OK); // rv-2 clean: ends no other chain
    order(t, "Goal: fix rv-1's findings").report();
    await until(() => t.launches.length === 3, "round 2 reviewed");
    assert.ok(t.launches[2].task.includes("(review rv-3, round 2 of max 2)"), t.launches[2].task);
    assert.ok(t.launches[2].task.includes("Previous review rv-1 (round 1)"));
    t.verdict(BLOCK);
    order(t, "Goal: fix rv-3's findings").report();
    await until(() => t.contents().length === 4, "round 3's report");
    assert.ok(t.contents()[3].endsWith(CAP(2, 2)), t.contents()[3]);
    assert.equal(t.launches.length, 3);
  });

  it("rv-39 1: an outside verdict for a failed gate review's commit, recorded after unrelated work, keeps its order and round", async () => {
    const t = setup("always", 2);
    await t.reviewed(); // wo-1, rv-1
    t.verdict(BLOCK);
    const launch = reviewGate.launch;
    reviewGate.launch = () => Promise.reject(new Error("model out of quota"));
    const fix = order(t, "Goal: fix rv-1's findings");
    const sha = fix.report();
    await until(() => t.contents().length === 2 && reviewRecord(registryDir(), "rv-2")?.state === "failed", "rv-2 failed");
    reviewGate.launch = launch;
    order(t, UNRELATED).report();
    await until(() => t.launches.length === 2, "the unrelated report reviewed");
    const tool = t.registeredTools.find((item: any) => item.name === "subagent_review");
    const recorded = await tool.execute("call", { name: "api", record: { sha, verdict: "BLOCK", text: BLOCK } });
    assert.match(recorded.content[0].text, new RegExp(`^Recorded review rv-4 of "api" ${fix.re} @\\w{7}: BLOCK · 0 P0 · 1 P1 \\(round 2\\)`));
    order(t, "Goal: fix rv-4's findings").report();
    await until(() => t.contents().length === 4, "round 3's report");
    assert.ok(t.contents()[3].endsWith(CAP(2, 2)), t.contents()[3]);
    assert.equal(t.launches.length, 2);
  });

  it("rv-39 2: the Goal ends at any heading: a review named only under `## Findings` links nothing", async () => {
    const t = setup("always");
    await t.reviewed();
    t.verdict(BLOCK);
    const b = order(t, "## Goal\nTG-5: act on Telegram input.\n\n## Findings\n1. rv-1 P1 cache");
    assert.equal(childOrders(t.api).get(b.re)?.fixes, null);
  });

  it("rv-41 3: an empty `## Goal` right before `## Findings` names nothing; the review under Findings links nothing", async () => {
    const t = setup("always");
    await t.reviewed();
    t.verdict(BLOCK);
    for (const message of ["## Goal\n## Findings\n1. rv-1 P1 cache", "## Goal\n\n## Findings\n1. rv-1 P1 cache", "Goal:\n### Findings\n- rv-1"]) {
      const b = order(t, message);
      assert.equal(childOrders(t.api).get(b.re)?.fixes, null, JSON.stringify(message));
    }
    const fix = order(t, "## Goal\nFix rv-1.\n## Findings\n1. P1 cache");
    assert.equal(childOrders(t.api).get(fix.re)?.fixes, "rv-1", `a Goal that names it still does: ${JSON.stringify([...childOrders(t.api)])}`);
  });

  it("rv-39 3: record is refused with the gate off, even while a report handed over with `l` keeps the tool; that decision still works", async () => {
    const t = setup("ask");
    const tool = t.registeredTools.find((item: any) => item.name === "subagent_review");
    const sha = order(t, "## Goal\nTG-6 extras.").report();
    await until(() => t.dialogs.length === 1, "the dialog");
    t.keys.push("l");
    await until(() => t.contents().length === 1, "handed to the lead");
    reviewGate.mode = "off";
    const refused = await tool.execute("call", { name: "api", record: { sha, verdict: "OK" } });
    assert.match(refused.content[0].text, /^Recording a review needs the review gate on; it is off\.$/);
    assert.equal(reviewRecord(registryDir(), "rv-1"), undefined);
    assert.match((await tool.execute("call", { name: "api" })).content[0].text, /^Review rv-1 of "api" wo-2 @\w{7} started/);
  });

  it("orders from before RB-2 (no fixes recorded) keep the per-child loop", async () => {
    const t = setup("always");
    await t.reviewed();
    t.verdict(BLOCK);
    t.deliver(); // wo-2, accepted with "Goal: fix": no `fixes` key
    assert.equal("fixes" in childOrders(t.api).get("wo-2")!, false);
    await until(() => t.contents().length === 2, "the legacy fix report");
    assert.ok(t.contents()[1].endsWith(CAP(1, 1)));
    t.deliver(); // the cap pass-over ended the loop: round 1 again
    await until(() => t.launches.length === 2, "reviewed as round 1");
    assert.ok(t.launches[1].task.includes("round 1 of max 1"));
  });
});
