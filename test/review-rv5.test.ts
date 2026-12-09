// RG-2 review round rv-5: subagent_review never reopens a commit already settled without a review; reports released
// together from the ask dialog each keep their own order and contract changes.
import { until } from "./helpers.ts";
import { child, fixture, lead, registryDir, report, repo } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseReportFields } from "../pi-extension/subagents/child-report.ts";
import { deliverPendingReport, setOrderState } from "../pi-extension/subagents/orders.ts";
import { queueReport } from "../pi-extension/subagents/reports.ts";
import { runningSubagents } from "../pi-extension/subagents/state.ts";
import { reviewGate, reviewStatus } from "../pi-extension/subagents/review.ts";

/** A done report on `re` at `sha` whose contract changes are `contract`. */
const reportWith = (sha: string, re: string, contract: string) => {
  const text = `Status: done\nChanges: y\nBranch/commit: pi-intent/x@${sha}\nContract changes: ${contract}`;
  return { v: 2 as const, re, state: "report" as const, report: text, aborted: false, fields: parseReportFields(text) };
};
const tool = (pi: ReturnType<typeof lead>) => async (params: Record<string, unknown> = {}) =>
  (await pi.registeredTools.find((item) => item.name === "subagent_review").execute("call", { name: "api", ...params })).content[0].text as string;

describe("rv-5 finding 1: a settled commit is not reopened by subagent_review", () => {
  it("wo-2 arrives as lead: no review; subagent_review({name}) launches nothing; /flock review api still does", async () => {
    const pi = lead();
    const review = tool(pi);
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    runningSubagents.set("api", api);
    reviewGate.mode = "auto";
    pi.lead.holdRuns();
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => pi.contents().length === 1, "wo-1 reaches the lead");
    setOrderState(api, "wo-2", "accepted", "Goal: the second order");
    queueReport(api.sessionFile, reportWith(sha, "wo-2", "POST /bets adds field `w`"));
    deliverPendingReport(api);
    pi.lead.settle(); // wo-1's run ends undecided
    await until(() => api.lastReport?.re === "wo-2", "wo-2 reaches the lead");
    assert.match(pi.contents()[1], /\(lead: no review\)\.$/);
    assert.equal(reviewStatus(api), "lead: no review");
    assert.equal(await review(), 'No report of "api" waits for your review decision. To review it anyway, ask the user to run /flock review api.');
    assert.equal(pi.launches.length, 0, "the normal tool call launches nothing");
    // The user's explicit override.
    await pi.registeredCommands.find((command) => command.name === "flock").handler("review api", pi.lead.ctx);
    assert.equal(pi.launches.length, 1);
  });
});

describe("rv-5 finding 2: reports released together keep their own fields", () => {
  it("batch dialog `l`: two held reports of api's commit and web's; each decision keeps its order and contract, the review is one report's", async () => {
    const pi = lead({ ui: true });
    const review = tool(pi);
    const a = repo("a");
    const b = repo("b");
    const api = child("api", a.cwd, a.base);
    // The same child twice (an old launch and a reopen): its second report is held behind the first, sharing its decision.
    const reopened = { ...api, id: "api-2", sessionFile: join(fixture.root, "api-2.jsonl"), orders: undefined };
    setOrderState(reopened, "wo-2", "accepted", "Goal: the second order");
    const web = child("web", b.cwd, b.base);
    runningSubagents.set("api", api);
    reviewGate.mode = "ask";
    queueReport(api.sessionFile, reportWith(a.sha, "wo-1", "GET /odds adds field `v`"));
    queueReport(reopened.sessionFile, reportWith(a.sha, "wo-2", "POST /bets adds field `w`"));
    queueReport(web.sessionFile, report(b.sha));
    pi.lead.holdRuns();
    deliverPendingReport(api);
    deliverPendingReport(reopened);
    deliverPendingReport(web);
    pi.keys.push("l");
    await until(() => pi.dialogs.length === 1, "the batch dialog");
    assert.match(pi.dialogs[0][0], /REVIEW\? · 2 finished children/);
    await until(() => pi.contents().length >= 1, "the first released report");
    const saved = JSON.parse(readFileSync(join(registryDir(), "reviews.json"), "utf8")).decisions;
    const fields = (envelope: string) => Object.entries(saved).filter(([key]) => key.startsWith(`${envelope}/`)).map(([, decision]: any) => [decision.re, decision.contractChanges, decision.delegated]).sort();
    assert.deepEqual(fields("api"), [["wo-1", "GET /odds adds field `v`", true], ["wo-2", "POST /bets adds field `w`", true]]);
    // The lead reviews the api report it received: built from that report alone.
    assert.match(await review(), /^Review rv-1 of "api" wo-1 @\w{7} started/);
    assert.ok(pi.launches[0].task.includes("GET /odds adds field `v`") && !pi.launches[0].task.includes("POST /bets"), pi.launches[0].task);
    assert.ok(pi.launches[0].task.includes("on order wo-1"));
  });
});
