// RB-1: the review round cap (`/flock review rounds`, config review.maxRounds) and the reviewer's focus lines.
// Where the fix loop ends is in review-cap-loop.test.ts, rv-11 and the rounds setting in review-cap-rounds.test.ts.
import { until } from "./helpers.ts";
import { BLOCK, CAP, setup } from "./review-cap-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reviewHoldsClose, reviewNow, reviewStatus } from "../pi-extension/subagents/review.ts";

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

  // RQ-1: every way a review starts hands the reviewer the report's Invariants claims.
  for (const mode of ["ask", "auto", "always"] as const) {
    it(`${mode}: the reviewer task carries the child's Invariants claims`, async () => {
      const t = setup(mode);
      await t.reviewed();
      const task = t.launches[0].task;
      assert.ok(task.includes("The child's Invariants claims:\n3 cleanup: test/x.test.ts › releases on error; n/a: 1, 2, 4, 5, 6, 7"), task);
    });
  }
});
