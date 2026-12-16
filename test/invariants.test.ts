// RQ-1: first-round reviews pass. The shipped repo/ops profiles carry the invariant checklist and an `Invariants:`
// report label, the lead's rules list a Failure semantics section, order parsing accepts it (or its absence), the
// reviewer's task checks the Invariants claims, and the Settings tab's rounds row shows the round-1 BLOCK rate.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMockExtensionApi, createTestDir } from "./helpers.ts";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { registerGoal } from "../pi-extension/subagents/goal.ts";
import { parseReportFields, workOrderAcceptance, workOrderGoal, workOrderSection } from "../pi-extension/subagents/child-report.ts";
import { reportSections } from "../pi-extension/subagents/miniapp-artifacts.ts";
import { forgetReviewStores, reviewTask, roundOneStats, roundOneSummary, type ReviewRecord, type ReviewTarget } from "../pi-extension/subagents/review.ts";
import { settingValue } from "../pi-extension/subagents/flock-settings.ts";

const profile = (name: string) => readFileSync(new URL(`../agents/${name}.md`, import.meta.url), "utf8");

const INVARIANTS = [
  "1. Confirm each prerequisite before acting, and act only on confirmed state.",
  "2. Re-read shared state after every await or IO before using it; authorize only from a fresh, successful read.",
  "3. Cleanup and release run on every path (`finally`), and success is claimed only from a confirmation or receipt.",
  "4. Serialize concurrent operations on the same resource.",
  "5. Identify things by an immutable key, never by position, count or latest.",
  "6. Nothing secret, no absolute path, no raw error text leaves through any output.",
  "7. Ordering is preserved (FIFO) across async boundaries and reloads.",
];

describe("RQ-1: child profiles", () => {
  for (const name of ["repo", "ops"]) {
    it(`${name}: the 7 invariants before the report, an Invariants: label between Verification and Branch/commit, the other labels unchanged`, () => {
      const body = profile(name);
      assert.match(body, /^## Before you report$/m);
      for (const line of INVARIANTS) assert.ok(body.includes(`\n${line}\n`), `${name}: ${line}`);
      assert.ok(body.indexOf("## Before you report") < body.indexOf("## Reporting"), "the checklist comes before the report format");
      const template = body.match(/## Reporting[\s\S]*?```\n([\s\S]*?)```/)?.[1].split("\n").filter(Boolean) ?? [];
      assert.deepEqual(template.map((line) => line.match(/^([A-Z][\w /]*?):/)?.[1]), ["Status", "Changes", "Contract changes", "Verification", "Invariants", "Branch/commit", "Open questions"]);
      // The labels the lead parses keep their exact text.
      for (const line of [
        "Status: done | blocked | partial",
        "Changes: <files/areas changed, one line each>",
        "Contract changes: <\"none\"; or \"internal: <what changed>\" when no other repo needs to act; else the exact API/schema/event shapes other repos must adopt>",
        "Verification: <commands run and results>",
        "Branch/commit: <branch>@<sha> of your last commit (feature/x@abc1234), or \"none\" when nothing was committed",
        "Open questions: <or \"none\">",
      ]) assert.ok(template.includes(line), `${name}: ${line}`);
      assert.match(body, /A work order has these sections: Goal, Context, Contract, Failure semantics, Scope, Out of scope, Acceptance\./);
    });
  }
});

describe("RQ-1: the lead's rules", () => {
  it("the subagent tool's work-order rule lists Failure semantics between Contract and Scope", () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const rule = registeredTools.find((tool) => tool.name === "subagent").promptGuidelines.find((line: string) => line.startsWith("Send each `repo` child a work order"));
    assert.ok(rule, "the work-order rule");
    const order = ["Goal", "Context (", "Contract (", "Failure semantics (", "Scope (", "Out of scope", "Acceptance ("].map((name) => rule.indexOf(name));
    assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])), rule);
    assert.match(rule, /Failure semantics \(what is authoritative, what happens on failure, timeout and partial success, what may run concurrently; optional for pure docs or UI work\)/);
  });

  it("the active goal's section list names Failure semantics too", async () => {
    const { api, handlers } = createMockExtensionApi();
    registerGoal(api, () => true);
    const ctx: any = { sessionManager: { getBranch: () => [{ type: "custom", customType: "pi-orchestrator-goal", data: { objective: "o", criteria: ["a"], status: "active" } }] }, hasUI: false, ui: { setStatus() {}, setWidget() {} } };
    const options = { sections: {} as Record<string, string> };
    for (const handler of handlers.get("before_agent_start") ?? []) await handler({ systemPromptOptions: options }, ctx);
    assert.match(options.sections.orchestrator_goal, /Goal, Context, Contract, Failure semantics, Scope, Out of scope, and Acceptance\./);
  });
});

describe("RQ-1: work-order sections", () => {
  const withIt = [
    "Goal: ship odds v2",
    "Context: why",
    "Contract: GET /v2/odds",
    "## Failure semantics",
    "The ack is authoritative; on timeout nothing is sent.",
    "Scope: api",
    "Out of scope: web",
    "Acceptance: npm test",
  ].join("\n");
  const without = withIt.replace("## Failure semantics\nThe ack is authoritative; on timeout nothing is sent.\n", "");

  it("reads Failure semantics as its own section, so it never runs into Contract", () => {
    assert.equal(workOrderSection(withIt, "failure semantics"), "The ack is authoritative; on timeout nothing is sent.");
    assert.equal(workOrderSection(withIt, "contract"), "GET /v2/odds");
    assert.equal(workOrderSection("Goal: x\n**Failure semantics:** none: docs only\nScope: docs", "failure semantics"), "none: docs only");
    assert.equal(workOrderGoal(withIt), "ship odds v2");
    assert.equal(workOrderAcceptance(withIt), "npm test");
  });

  it("an order without it parses as before", () => {
    assert.equal(workOrderSection(without, "failure semantics"), "");
    assert.equal(workOrderSection(without, "contract"), "GET /v2/odds");
    assert.equal(workOrderGoal(without), "ship odds v2");
    assert.equal(workOrderAcceptance(without), "npm test");
  });
});

describe("RQ-1: the Invariants: report field", () => {
  const report = [
    "Status: done",
    "Changes: x.ts",
    "Verification: npm test (12 pass)",
    "Invariants:",
    "- 2 fresh read: test/x.test.ts › re-reads after the merge",
    "- 3 cleanup: test/x.test.ts › releases on error",
    "- n/a: 1, 4, 5, 6, 7",
    "Branch/commit: feat/x@abc1234",
    "Open questions: none",
  ].join("\n");

  it("ends Verification and keeps its own lines; the other fields are unchanged", () => {
    assert.deepEqual(parseReportFields(report), {
      status: "done",
      verification: "npm test (12 pass)",
      invariants: "- 2 fresh read: test/x.test.ts › re-reads after the merge\n- 3 cleanup: test/x.test.ts › releases on error\n- n/a: 1, 4, 5, 6, 7",
      branch: "feat/x",
      commit: "abc1234",
    });
  });

  it("keeps an all-n/a value, so the reviewer can flag one that applies; a report without it has none", () => {
    assert.equal(parseReportFields("Status: done\nInvariants: n/a (docs only)\nBranch/commit: none").invariants, "n/a (docs only)");
    assert.equal("invariants" in parseReportFields("Status: done\nVerification: ok\nBranch/commit: none"), false);
  });

  it("the Mini App's report shows it as its own section", () => {
    assert.deepEqual(reportSections(report).map((section) => section.heading), ["Status", "Changes", "Verification", "Invariants", "Branch/commit", "Open questions"]);
  });
});

describe("RQ-1: the reviewer's task", () => {
  const found: ReviewTarget = { child: "api", cwd: "/tmp/api", sessionFile: "/tmp/api.jsonl", sha: "abc1234", base: "def5678", commits: 1, files: 1, added: 1, deleted: 0, round: 1 };

  it("passes the child's Invariants claims on and asks to check them, major issues only", () => {
    const task = reviewTask({ ...found, invariants: "- 3 cleanup: test/x.test.ts › releases on error\n- n/a: 1, 2, 4, 5, 6, 7" }, "rv-1");
    assert.ok(task.includes("The child's Invariants claims:\n- 3 cleanup: test/x.test.ts › releases on error\n- n/a: 1, 2, 4, 5, 6, 7"), task);
    assert.match(task, /Check each claim against the code and tests: the named test exists and proves it\. Flag an invariant the diff needs but marks n\/a or leaves out\. Same bar: only what breaks in normal use is P0\/P1\./);
    assert.ok(task.includes("Major issues only (see your profile)"));
  });

  it("a report without the field says so, and still asks for the check", () => {
    const task = reviewTask(found, "rv-1");
    assert.ok(task.includes("The child's Invariants claims: (none in its report)"), task);
    assert.match(task, /Flag an invariant the diff needs but marks n\/a or leaves out/);
  });
});

describe("RQ-1: the round-1 summary line", () => {
  const record = (n: number, extra: Partial<ReviewRecord>): ReviewRecord => ({ id: `rv-${n}`, child: "api", sha: "a", base: "b", round: 1, state: "done", verdict: "OK", p0: 0, p1: 0, ...extra });

  it("the last 10 finished round-1 reviews: count, BLOCK share and P0+P1 per review", () => {
    const records = [
      // Older than the last 10: left out.
      record(1, { verdict: "BLOCK", p0: 9, p1: 9 }),
      record(2, { verdict: "BLOCK", p0: 9, p1: 9 }),
      ...Array.from({ length: 10 }, (_, i) => record(i + 3, i < 7 ? { verdict: "BLOCK", p0: i % 2, p1: 2 } : { verdict: "OK with notes" })),
      // Not a finished round-1 review: never counted.
      record(13, { round: 2, verdict: "BLOCK", p1: 5 }),
      record(14, { state: "running", verdict: undefined }),
      record(15, { state: "failed", verdict: undefined }),
    ];
    // Out of order on disk: by id.
    assert.equal(roundOneStats([...records].reverse()), "round-1: 10 reviews · BLOCK 70% · P0+P1 1.7/review");
    assert.equal(roundOneStats(records.slice(2, 5)), "round-1: 3 reviews · BLOCK 100% · P0+P1 2.3/review");
    assert.equal(roundOneStats([]), undefined);
    assert.equal(roundOneStats([record(13, { round: 2 })]), undefined);
  });

  it("from a reviews.json; a missing or corrupt file shows nothing", () => {
    const root = createTestDir();
    const good = join(root, "good");
    mkdirSync(good);
    writeFileSync(join(good, "reviews.json"), JSON.stringify({ seq: 2, reviews: { "rv-1": record(1, { verdict: "BLOCK", p1: 3 }), "rv-2": record(2, {}), "rv-3": null }, decisions: {} }));
    const corrupt = join(root, "corrupt");
    mkdirSync(corrupt);
    writeFileSync(join(corrupt, "reviews.json"), "{not json");
    const odd = join(root, "odd");
    mkdirSync(odd);
    writeFileSync(join(odd, "reviews.json"), JSON.stringify({ reviews: [1, "x", { round: "1" }] }));
    forgetReviewStores();
    assert.equal(roundOneSummary(good), "round-1: 2 reviews · BLOCK 50% · P0+P1 1.5/review");
    assert.equal(roundOneSummary(corrupt), undefined);
    assert.equal(roundOneSummary(odd), undefined);
    assert.equal(roundOneSummary(join(root, "missing")), undefined);
    assert.equal(roundOneSummary(undefined), undefined);
    forgetReviewStores();
  });

  it("shows on the Settings tab's rounds row, dim, and nothing without it", () => {
    const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
    assert.equal(strip(settingValue("rounds", { flockOn: true, autoSpawn: false, reviewRounds: 1, reviewStats: "round-1: 2 reviews · BLOCK 50% · P0+P1 1.5/review" })), "‹ 1 ›  round-1: 2 reviews · BLOCK 50% · P0+P1 1.5/review");
    assert.equal(settingValue("rounds", { flockOn: true, autoSpawn: false, reviewRounds: 1 }), "‹ 1 ›");
  });
});
