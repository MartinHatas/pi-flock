// RG-2 panes: the lead marks a child's pane with its review state; a reviewer's pane badge names its child in the child's colour.
import { fakeTmux, tmuxIdle, until } from "./helpers.ts";
import { child, fixture, lead, report, repo } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deliverPendingReport } from "../pi-extension/subagents/orders.ts";
import { queueReport } from "../pi-extension/subagents/reports.ts";
import { reviewGate } from "../pi-extension/subagents/review.ts";
import { publishReviewMarks } from "../pi-extension/subagents/panel.ts";
import { markChildPane, setChildReviewMark } from "../pi-extension/subagents/tmux.ts";
import { reviewCard } from "../pi-extension/subagents/child-phase.ts";

describe("review marks", () => {
  it("the lead writes the child's review state on its pane once per change, and clears it", async () => {
    fixture.tmux.restore();
    fixture.tmux = fakeTmux({ pane: null, tmux: "/tmp/fake-review,1,0" });
    const pi = lead();
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base, { surface: "%31" });
    reviewGate.mode = "always";
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => pi.contents().length === 1, "the report");
    publishReviewMarks([api]);
    publishReviewMarks([api]);
    await tmuxIdle();
    const writes = fixture.tmux.calls().filter((line) => line.includes("@pi-child-review"));
    assert.deepEqual(writes, ["set-option -p -t %31 @pi-child-review reviewing ; set-option -p -t %31 @pi-child-review-text reviewing rv-1"], "once");
    setChildReviewMark("%31", undefined);
    await tmuxIdle();
    assert.match(fixture.tmux.calls().at(-1)!, /^set-option -p -u -t %31 @pi-child-review ; set-option -p -u -t %31 @pi-child-review-text$/);
  });

  it("the child's card: under review, BLOCK — fix order expected; OK and skips leave READY TO CLOSE", () => {
    assert.deepEqual([reviewCard({ phase: "reviewing", text: "reviewing rv-2" })?.title, reviewCard({ phase: "reviewing", text: "reviewing rv-2" })?.next.short], ["UNDER REVIEW rv-2", "under review rv-2"]);
    assert.equal(reviewCard({ phase: "block", text: "BLOCK 1·P0" })?.next.short, "BLOCK — fix order expected");
    assert.equal(reviewCard({ phase: "decision", text: "review?" })?.title, "REVIEW?");
    assert.equal(reviewCard({ phase: "ok", text: "OK" }), undefined);
    assert.equal(reviewCard({ phase: "skipped", text: "lead skipped: docs" }), undefined);
    assert.equal(reviewCard(undefined), undefined);
  });
});

describe("reviewer pane", () => {
  it("its badge reads `rv-2 ▸ <child>` in the child's colour", () => {
    fixture.tmux.restore();
    fixture.tmux = fakeTmux({ pane: null, tmux: "/tmp/fake-review,1,0" });
    markChildPane("%12", "{}", "review-api", { label: "rv-2 ▸ api", color: "colour213" });
    const calls = fixture.tmux.calls();
    assert.ok(calls.includes("set-option -p -t %12 @pi-child-label rv-2 ▸ api"), calls.join("\n"));
    assert.ok(calls.includes("set-option -p -t %12 @pi-child-color colour213"));
    markChildPane("%13", "{}", "api");
    assert.ok(fixture.tmux.calls().includes("set-option -p -t %13 @pi-child-label ◆13 api"), "others keep their own badge");
  });
});
