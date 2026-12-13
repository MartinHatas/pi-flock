// RG-2 decision dialog: `d` shows the diff read-only and returns to the decision; `l` hands the report to the lead (the auto path).
import { until } from "./helpers.ts";
import { child, lead, report, repo } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deliverPendingReport } from "../pi-extension/subagents/orders.ts";
import { queueReport } from "../pi-extension/subagents/reports.ts";
import { runningSubagents } from "../pi-extension/subagents/state.ts";
import { leadToolWanted, reviewGate, reviewStatus } from "../pi-extension/subagents/review.ts";

function asking() {
  const pi = lead({ ui: true });
  const { cwd, base, sha } = repo();
  const api = child("api", cwd, base);
  runningSubagents.set("api", api);
  reviewGate.mode = "ask";
  queueReport(api.sessionFile, report(sha));
  deliverPendingReport(api);
  const tool = pi.registeredTools.find((item) => item.name === "subagent_review");
  const review = async (params: Record<string, unknown> = {}) => (await tool.execute("call", { name: "api", ...params })).content[0].text as string;
  return { ...pi, api, sha, review };
}

describe("decision dialog", () => {
  it("d: a read-only, scrollable stat + patch view; Esc goes back to the same decision", async () => {
    const t = asking();
    t.keys.push("d");
    await until(() => t.dialogs.length === 2, "the diff view");
    const diff = t.dialogs[1];
    assert.match(diff[0], /^╭ ◆ DIFF · api · wo-1 · round 1 ─+/);
    assert.ok(diff.some((line) => /a\.ts \| 1 \+/.test(line)), diff.join("\n"));
    assert.ok(diff.some((line) => /│ \+\+\+ b\/a\.ts/.test(line)), "the patch");
    assert.match(diff.at(-1)!, /Esc back/);
    t.keys.push("\x1b");
    await until(() => t.dialogs.length === 3, "back to the decision");
    assert.match(t.dialogs[2][0], /REVIEW\? · api · wo-1/);
    assert.equal(t.contents().length, 0, "still held");
    t.keys.push("s");
    await until(() => t.contents().length === 1, "the report");
    assert.match(t.contents()[0], /Review skipped by user\.$/);
  });

  it("l: the report goes on with the auto hint and the lead decides it, even outside auto", async () => {
    const t = asking();
    assert.match(await t.review(), /^The report of "api" waits for the user's review decision in the lead pane; it is not yours to decide\. To review it anyway, ask the user to run \/flock review api\.$/, "held for the user, not handed over yet");
    t.keys.push("l");
    await until(() => t.contents().length === 1, "the report");
    assert.match(t.contents()[0], /\n\nReview gate auto: 2 commits · 2 files \+2 −0 @\w{7}; call subagent_review\(\{name:"api"\}\)/);
    assert.equal(reviewStatus(t.api), "lead deciding");
    assert.equal(leadToolWanted(), true, "subagent_review is offered while it waits");
    assert.match(await t.review(), /^Review rv-1 of "api" wo-1 @\w{7} started/);
    assert.equal(t.launches.length, 1);
    assert.equal(reviewGate.mode, "ask", "the mode stays");
    reviewGate.mode = "off";
    assert.equal(leadToolWanted(), false, "nothing handed over waits, gate off");
  });
});
