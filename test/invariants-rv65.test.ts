// RQ-1 rv-65: the fixes of review rv-65 and its two follow-ups. One report scanner (child-report.ts scanReport) feeds
// the lead's fields, the Mini App's report sections and the timeline's highlights: a shared table of report samples
// runs through all three. Also: the Invariants claims survive a lead reload for a manual review, the round-1 summary
// never writes reviews.json, the order's Failure semantics reaches the reviewer (orders.json), and the Mini App's launch
// form offers it.
import { until } from "./helpers.ts";
import { setup } from "./review-cap-fixtures.ts";
import { git } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTestDir } from "./helpers.ts";
import { parseReportFields } from "../pi-extension/subagents/child-report.ts";
import { reportSections } from "../pi-extension/subagents/miniapp-artifacts.ts";
import { timelineLines } from "../pi-extension/subagents/timeline.ts";
import { PALETTE } from "../pi-extension/subagents/palette.ts";
import { forgetReviewStores, reviewGate, reviewNow, reviewTask, roundOneSummary, type ReviewTarget } from "../pi-extension/subagents/review.ts";
import { childOrders, deliverPendingReport, setOrderState } from "../pi-extension/subagents/orders.ts";
import { queueReport } from "../pi-extension/subagents/reports.ts";
import { composeTask, LAUNCH_SECTIONS, LAUNCH_TEMPLATES } from "../miniapp/shared/launch.ts";
import { launchFormView, newDraft } from "../miniapp/web/launch.ts";

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

type Sample = { name: string; text: string; labels: string[]; invariants?: string; contract?: string };
const SAMPLES: Sample[] = [
  {
    name: "an older report: a nested `- Invariants:` bullet stays in Contract changes",
    text: [
      "Status: done",
      "Contract changes:",
      "  - GET /v2/odds adds `market`",
      "  - Invariants: market ids are immutable",
      "  - consumers must read `market` before `price`",
      "Branch/commit: feat/x@abc1234",
    ].join("\n"),
    labels: ["Status", "Contract changes", "Branch/commit"],
    contract: "- GET /v2/odds adds `market`\n  - Invariants: market ids are immutable\n  - consumers must read `market` before `price`",
  },
  {
    name: "an unindented bullet in a plain report is nested too",
    text: "Status: done\nContract changes:\n- Invariants: ids are immutable\n- consumers must pin v2\nOpen questions: none",
    labels: ["Status", "Contract changes", "Open questions"],
    contract: "- Invariants: ids are immutable\n- consumers must pin v2",
  },
  {
    name: "a bold label with blank lines between its bullets keeps every claim",
    text: [
      "**Status:** done",
      "**Verification:** npm test",
      "**Invariants:**",
      "",
      "- 2: test/a.test.ts › re-reads after the merge",
      "",
      "- 3: test/a.test.ts › releases on error",
      "",
      "- n/a: 1, 4, 5, 6, 7",
      "",
      "**Branch/commit:** feat/x@abc1234",
    ].join("\n"),
    labels: ["Status", "Verification", "Invariants", "Branch/commit"],
    invariants: "- 2: test/a.test.ts › re-reads after the merge\n\n- 3: test/a.test.ts › releases on error\n\n- n/a: 1, 4, 5, 6, 7",
  },
  {
    name: "a bulleted report: Invariants at the report's own level",
    text: "- **Status:** done\n- **Contract changes**: none\n- **Invariants:** 5: test/k.test.ts › keys by id\n- **Branch/commit:** feat/x@abc1234",
    labels: ["Status", "Contract changes", "Invariants", "Branch/commit"],
    invariants: "5: test/k.test.ts › keys by id",
  },
  {
    name: "an old report without Invariants",
    text: "Status: done\nChanges: x.ts\nContract changes: POST /bets adds `w`\nVerification: npm test\nBranch/commit: feat/x@abc1234\nOpen questions: none",
    labels: ["Status", "Changes", "Contract changes", "Verification", "Branch/commit", "Open questions"],
    contract: "POST /bets adds `w`",
  },
];

/** The timeline's lines of a report, by the colour it gave them: contract changes ones. */
function timelineContract(text: string): string[] {
  const report = { kind: "report" as const, status: "done" as const, chip: "done", text, fields: parseReportFields(text) };
  const { lines } = timelineLines({ header: {}, orders: [{ id: "wo-1", text: "Goal: x", events: [report] }] }, 400, () => []);
  return lines.filter((line) => line.includes(PALETTE.reported.ansi)).map((line) => strip(line).trim());
}

describe("rv-65: one report scanner, the same fields everywhere", () => {
  for (const sample of SAMPLES) {
    it(sample.name, () => {
      const fields = parseReportFields(sample.text);
      const sections = reportSections(sample.text);
      // Every consumer sees the same labels.
      assert.deepEqual(sections.map((section) => section.heading), sample.labels, "Mini App sections");
      assert.equal(fields.invariants, sample.invariants, "lead fields: invariants");
      assert.equal(sections.find((section) => section.heading === "Invariants")?.text, sample.invariants, "Mini App: invariants");
      if (sample.contract) {
        assert.equal(fields.contractChanges, sample.contract, "lead fields: contract");
        assert.equal(sections.find((section) => section.heading === "Contract changes")?.text, sample.contract, "Mini App: contract");
        const highlighted = timelineContract(sample.text);
        // The timeline highlights the whole contract, the nested line and what follows it included.
        for (const line of sample.contract.split("\n").map((part) => part.trim())) assert.ok(highlighted.some((row) => row.endsWith(line)), `timeline: ${line} in ${JSON.stringify(highlighted)}`);
        assert.ok(!highlighted.some((line) => line.startsWith("Branch/commit") || line.startsWith("Open questions")), "the next label ends it");
      }
    });
  }

  it("a report wrapped in a fence: labels still count, in every consumer", () => {
    const text = "```\nStatus: done\nInvariants: 4: test/q.test.ts › one at a time\nBranch/commit: feat/x@abc1234\n```";
    assert.deepEqual(parseReportFields(text), { status: "done", invariants: "4: test/q.test.ts › one at a time", branch: "feat/x", commit: "abc1234" });
    // The Mini App keeps the fence lines as text (the opening one before any label).
    assert.deepEqual(reportSections(text).map((section) => section.heading), ["", "Status", "Invariants", "Branch/commit"]);
  });
});

describe("rv-65: Invariants claims after a lead reload", () => {
  const withClaims = (sha: string, re: string, invariants?: string) => {
    const text = `Status: done\nChanges: x\nVerification: npm test\n${invariants ? `Invariants: ${invariants}\n` : ""}Branch/commit: pi-intent/x@${sha}`;
    return { v: 2 as const, re, state: "report" as const, report: text, aborted: false, fields: parseReportFields(text) };
  };
  /** A done report delivered, then a reload: the done report isn't restored in memory, the stores are read again. */
  const reload = async (t: ReturnType<typeof setup>, invariants?: string) => {
    const sent = t.contents().length;
    const re = `wo-${sent + 1}`;
    setOrderState(t.api, re, "accepted", "Goal: fix");
    queueReport(t.api.sessionFile, withClaims(git(t.cwd, "rev-parse", "HEAD"), re, invariants));
    deliverPendingReport(t.api);
    await until(() => t.contents().length === sent + 1, "the report");
    t.api.lastReport = undefined;
    forgetReviewStores();
  };

  it("a manual review gets the claims saved with the last report's commit", async () => {
    const t = setup("off" as any);
    await reload(t, "3: test/x.test.ts › releases on error; n/a: 1, 2, 4, 5, 6, 7");
    const result = await reviewNow(t.api);
    assert.equal(result.ok, true, result.text);
    assert.ok(t.launches.at(-1).task.includes("The child's Invariants claims:\n3: test/x.test.ts › releases on error; n/a: 1, 2, 4, 5, 6, 7"), t.launches.at(-1).task);
  });

  it("a later report without claims: none, never the earlier report's", async () => {
    const t = setup("off" as any);
    await reload(t, "3: test/x.test.ts › releases on error");
    await reload(t);
    const result = await reviewNow(t.api);
    assert.equal(result.ok, true, result.text);
    assert.ok(t.launches.at(-1).task.includes("The child's Invariants claims: (none in its report)"), t.launches.at(-1).task);
  });
});

describe("rv-65: the round-1 summary is read-only", () => {
  it("a cold read outside auto never rewrites reviews.json, a pending decision included", () => {
    const dir = join(createTestDir(), "artifacts");
    mkdirSync(dir);
    const file = join(dir, "reviews.json");
    const saved = JSON.stringify({
      seq: 1,
      reviews: { "rv-1": { id: "rv-1", child: "api", sha: "a", base: "b", round: 1, state: "done", verdict: "BLOCK", p0: 1, p1: 1 } },
      decisions: { "api/1.json": { child: "api", sha: "c", lead: "pending", at: 1 } },
    });
    writeFileSync(file, saved);
    const mode = reviewGate.mode;
    reviewGate.mode = "ask";
    forgetReviewStores();
    try {
      assert.equal(roundOneSummary(dir), "round-1: 1 reviews · BLOCK 100% · P0+P1 2.0/review");
      assert.equal(roundOneSummary(dir), "round-1: 1 reviews · BLOCK 100% · P0+P1 2.0/review");
      assert.equal(readFileSync(file, "utf8"), saved, "untouched");
    } finally {
      reviewGate.mode = mode;
      forgetReviewStores();
    }
  });
});

describe("rv-65 A: the order's Failure semantics reaches the reviewer", () => {
  const ORDER = "Goal: ship odds v2\nContract: GET /v2/odds\nFailure semantics: the ack is authoritative; on timeout nothing is sent.\nScope: api\nAcceptance: npm test";

  it("orders.json keeps it per order; an old file without it still loads", () => {
    const sessionFile = join(createTestDir(), "api.jsonl");
    setOrderState({ sessionFile } as any, "wo-1", "accepted", ORDER);
    assert.equal(JSON.parse(readFileSync(`${sessionFile}.orders.json`, "utf8"))["wo-1"].failureSemantics, "the ack is authoritative; on timeout nothing is sent.");
    assert.equal(childOrders({ sessionFile } as any).get("wo-1")?.failureSemantics, "the ack is authoritative; on timeout nothing is sent.");
    // A later state change without text keeps it.
    setOrderState({ sessionFile } as any, "wo-1", "reported");
    assert.equal(childOrders({ sessionFile } as any).get("wo-1")?.failureSemantics, "the ack is authoritative; on timeout nothing is sent.");
    const old = join(createTestDir(), "old.jsonl");
    writeFileSync(`${old}.orders.json`, JSON.stringify({ "wo-1": { state: "reported", goal: "g", acceptance: "a" }, "wo-2": "accepted", "wo-3": { state: "accepted", failureSemantics: 7 } }));
    const loaded = childOrders({ sessionFile: old } as any);
    assert.deepEqual(loaded.get("wo-1"), { state: "reported", goal: "g", text: undefined, acceptance: "a" });
    assert.equal(loaded.get("wo-2")?.state, "accepted");
    assert.equal("failureSemantics" in loaded.get("wo-3")!, false, "a malformed value is dropped");
  });

  it("the reviewer task carries it after Acceptance; an order without it adds nothing", () => {
    const found: ReviewTarget = { child: "api", cwd: "/x", sessionFile: "/x.jsonl", sha: "abc1234", base: "def5678", commits: 1, files: 1, added: 1, deleted: 0, round: 1, acceptance: "npm test" };
    const task = reviewTask({ ...found, failureSemantics: "the ack is authoritative" }, "rv-1");
    assert.ok(task.includes("Acceptance:\nnpm test\n\nFailure semantics (from the order; check the diff holds to them):\nthe ack is authoritative\n"), task);
    assert.ok(!reviewTask(found, "rv-1").includes("Failure semantics"));
  });

  it("through the gate: the order's Failure semantics in the reviewer's task", async () => {
    const t = setup("always");
    setOrderState(t.api, "wo-1", "queued", ORDER);
    await t.reviewed();
    assert.ok(t.launches[0].task.includes("Failure semantics (from the order; check the diff holds to them):\nthe ack is authoritative; on timeout nothing is sent."), t.launches[0].task);
  });
});

describe("rv-65 B: the Mini App launch form offers Failure semantics", () => {
  it("between Contract and Scope, optional; the Feature and Bugfix templates prompt it", () => {
    assert.deepEqual([...LAUNCH_SECTIONS], ["Goal", "Context", "Contract", "Failure semantics", "Scope", "Out of scope", "Acceptance"]);
    assert.equal(composeTask({ Goal: "g", Contract: "c", "Failure semantics": "f", Scope: "s" }), "Goal: g\n\nContract: c\n\nFailure semantics: f\n\nScope: s");
    for (const id of ["feature", "bugfix"]) assert.ok(LAUNCH_TEMPLATES.find((template) => template.id === id)?.sections["Failure semantics"], id);
    const options = { profiles: [{ name: "repo", worktree: true as const }], cwds: [{ path: "…/api", key: "0123456789ab" }], templates: LAUNCH_TEMPLATES };
    const draft = newDraft(options);
    assert.equal(draft.sections["Failure semantics"], "");
    assert.deepEqual(launchFormView({ ...draft, sections: { ...draft.sections, Goal: "g" } }, options, []).problems, [], "optional");
  });
});
