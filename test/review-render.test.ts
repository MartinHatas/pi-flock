// RG-2 lead transcript: the reviewer's verdict renders as a review box; a report's review trailer renders as a chip.
import { until } from "./helpers.ts";
import { child, fixture, lead, registryDir, report, repo, strip } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it, before } from "node:test";
import { join } from "node:path";
import { deliverPendingReport } from "../pi-extension/subagents/orders.ts";
import { queueReport } from "../pi-extension/subagents/reports.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { completionMessage } from "../pi-extension/subagents/watch.ts";
import { reviewGate } from "../pi-extension/subagents/review.ts";
import { REVIEW_PALETTE } from "../pi-extension/subagents/palette.ts";
import { setTranscriptMode } from "../pi-extension/subagents/transcript.ts";
import { statusConfig as transcriptConfig } from "../pi-extension/subagents/state.ts";

// These tests check the full boxes: transcript full, also in each session they start. The compact lines: transcript.test.ts.
before(() => {
  transcriptConfig.flockDefaults.transcript = "full";
  setTranscriptMode("full");
});

const theme = { fg: (_c: string, text: string) => text, bg: (_c: string, text: string) => text, bold: (text: string) => text, inverse: (text: string) => text };
const SUMMARY = "## Review\n- Correct: tests\n- Finding: P0, cache never invalidated, api.ts:12\n- Finding: P1, missing test\n- Finding: P1, retry unbounded\n- Finding: P2, naming\n- Merge verdict: BLOCK";

async function gated(mode: "always" | "auto") {
  const pi = lead();
  const { cwd, base, sha } = repo();
  const api = child("api", cwd, base);
  reviewGate.mode = mode;
  queueReport(api.sessionFile, report(sha));
  deliverPendingReport(api);
  await until(() => pi.contents().length === 1, "the report");
  const render = (message: any, expanded = false) =>
    pi.registeredMessageRenderers.find((item) => item.name === message.customType).renderer(message, { expanded }, theme).render(110).map(strip);
  return { ...pi, api, sha, cwd, render };
}

describe("subagent_review renderer", () => {
  it("the verdict box: header chip coloured by verdict, P0/P1 lines collapsed, the whole review expanded; the content stays parseable", async () => {
    const t = await gated("always");
    const reviewer: any = { id: "r1", name: "review-api", agent: "reviewer", task: "", surface: "%9", startTime: 0, interactive: false, persistent: false, sessionFile: join(fixture.root, "r.jsonl"), registryDir: registryDir(), cwd: t.cwd, review: t.launches[0].review, statusState: createStatusState({ startTimeMs: 0 }) };
    const final = completionMessage(reviewer, { name: "review-api", task: "", summary: SUMMARY, exitCode: 0, elapsed: 60 });
    assert.equal(final.message.customType, "subagent_review");
    // What the lead model reads: unchanged tag line, then the result.
    assert.match(final.message.content, new RegExp(`^Review rv-1 of api wo-1 @${t.sha.slice(0, 7)}: BLOCK · 1 P0 · 2 P1 · by github-copilot/gpt-6.2-sol\n\nSub-agent "review-api" completed`));
    const collapsed = t.render(final.message);
    const body = collapsed.join("\n");
    assert.ok(body.includes(`Review rv-1 of api wo-1 @${t.sha.slice(0, 7)} · ✗ BLOCK 1·P0 2·P1 · gpt-6.2-sol`), body);
    assert.ok(body.includes("P0, cache never invalidated, api.ts:12") && body.includes("P1, retry unbounded"));
    assert.ok(!body.includes("P2, naming") && !body.includes("Correct: tests"), "collapsed: only P0/P1");
    const raw = t.registeredMessageRenderers.find((item) => item.name === "subagent_review").renderer(final.message, { expanded: false }, theme).render(110).join("");
    assert.ok(raw.includes(`${REVIEW_PALETTE.block.ansi}✗ BLOCK 1·P0 2·P1`), "in the BLOCK swatch");
    const expanded = t.render(final.message, true).join("\n");
    assert.ok(expanded.includes("P2, naming") && expanded.includes("Correct: tests"));
    // OK is green.
    const ok = completionMessage({ ...reviewer, review: { ...t.launches[0].review } }, { name: "review-api", task: "", summary: "Merge verdict: OK", exitCode: 0, elapsed: 1 });
    assert.ok(t.render(ok.message).join("\n").includes("· ✓ OK"));
  });
});

describe("report trailer chip", () => {
  it("auto: the hint renders as `◇ lead deciding`; the model still reads the hint line", async () => {
    const t = await gated("auto");
    const sent = t.sentMessages[0].message;
    assert.match(sent.content, /\n\nReview gate auto: .*subagent_review/);
    assert.deepEqual(sent.details.reviewChip, { phase: "lead", text: "lead deciding" });
    const lines = t.render(sent, true);
    assert.ok(lines.some((line) => line.includes("◇ lead deciding")), lines.join("\n"));
    assert.ok(!lines.some((line) => line.includes("Review gate auto:")), "the hint line renders as its chip");
  });

  it("always: `◉ rv-1 started`", async () => {
    const t = await gated("always");
    const sent = t.sentMessages[0].message;
    assert.deepEqual(sent.details.reviewChip, { phase: "reviewing", text: "rv-1 started" });
    assert.ok(t.render(sent).some((line) => line.includes("◉ rv-1 started")));
  });

  it("a skip: `– review skipped`", async () => {
    const pi = lead({ ui: true });
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    reviewGate.mode = "ask";
    pi.keys.push("s");
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => pi.contents().length === 1, "the report");
    assert.deepEqual(pi.sentMessages[0].message.details.reviewChip, { phase: "skipped", text: "review skipped" });
  });
});
