// RG-2 review round rv-4: a lead decision is per commit; a second report of the same commit queued behind the first
// shares how the first ended, and keeps its own order and contract changes.
import { until } from "./helpers.ts";
import { child, lead, registryDir, report, repo } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseReportFields } from "../pi-extension/subagents/child-report.ts";
import { deliverPendingReport, setOrderState } from "../pi-extension/subagents/orders.ts";
import { queueReport } from "../pi-extension/subagents/reports.ts";
import { runningSubagents } from "../pi-extension/subagents/state.ts";
import { reviewGate, reviewStatus } from "../pi-extension/subagents/review.ts";

/** wo-1 reaches the lead (its run stays busy); wo-2, same commit, other contract, is decided and queued behind it. */
async function twoReportsOneCommit() {
  const pi = lead();
  const { cwd, base, sha } = repo();
  const api = child("api", cwd, base);
  runningSubagents.set("api", api);
  reviewGate.mode = "auto";
  pi.lead.holdRuns();
  queueReport(api.sessionFile, report(sha));
  deliverPendingReport(api);
  await until(() => pi.contents().length === 1, "wo-1 reaches the lead");
  setOrderState(api, "wo-2", "accepted", "Goal: the second order");
  const text = `Status: done\nChanges: y\nBranch/commit: pi-intent/x@${sha}\nContract changes: POST /bets adds field \`w\``;
  queueReport(api.sessionFile, { v: 2, re: "wo-2", state: "report", report: text, aborted: false, fields: parseReportFields(text) });
  deliverPendingReport(api);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(pi.contents().length, 1, "wo-2 is queued");
  const tool = pi.registeredTools.find((item) => item.name === "subagent_review");
  const review = async (params: Record<string, unknown> = {}) => (await tool.execute("call", { name: "api", ...params })).content[0].text as string;
  return { ...pi, api, sha, review };
}

describe("rv-4: one decision per commit across queued reports", () => {
  it("the lead settles without deciding wo-1: the queued wo-2 of the same commit arrives as lead: no review, with no invitation", async () => {
    const t = await twoReportsOneCommit();
    // Each report keeps its own order and contract changes.
    const saved = Object.values(JSON.parse(readFileSync(join(registryDir(), "reviews.json"), "utf8")).decisions) as any[];
    assert.deepEqual(saved.map((decision) => [decision.re, decision.contractChanges]), [["wo-1", "GET /odds adds field `v`"], ["wo-2", "POST /bets adds field `w`"]]);
    t.lead.settle();
    await until(() => t.contents().length === 2, "wo-2 reaches the lead");
    assert.doesNotMatch(t.contents()[1], /subagent_review/);
    assert.match(t.contents()[1], /\n\nReview not started: the lead's run ended without a review decision \(lead: no review\)\.$/);
    assert.deepEqual(t.sentMessages[1].message.details.reviewChip, { phase: "skipped", text: "lead: no review" });
    assert.equal(reviewStatus(t.api), "lead: no review");
    assert.match(await t.review({ skip: true, reason: "docs" }), /^No report of "api" waits for your review decision\./);
    assert.equal(t.launches.length, 0);
  });

  it("the lead reviews wo-1: the queued wo-2 arrives naming that review, not inviting another; the reviewer gets wo-1's order", async () => {
    const t = await twoReportsOneCommit();
    assert.match(await t.review(), /^Review rv-1 of "api" wo-1 @\w{7} started/);
    assert.ok(t.launches[0].task.includes("GET /odds adds field `v`") && !t.launches[0].task.includes("POST /bets"), "wo-1's contract only");
    t.lead.settle();
    await until(() => t.contents().length === 2, "wo-2 reaches the lead");
    assert.match(t.contents()[1], /\n\nReview rv-1 started \(review-api\); wait for its verdict before merging\.$/);
    assert.deepEqual(t.sentMessages[1].message.details.reviewChip, { phase: "reviewing", text: "rv-1 started" });
    assert.equal(t.launches.length, 1);
  });
});
