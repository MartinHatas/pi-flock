// RB-1: the review fix loop ends on a clean verdict, a skip or a cap pass-over; the next report is round 1 again.
// Split from review-cap.test.ts: the skip test waits out three real review batch windows (REVIEW_BATCH_WINDOW_MS).
import { until } from "./helpers.ts";
import { BLOCK, setup } from "./review-cap-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

describe("the fix loop ends", () => {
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
});
