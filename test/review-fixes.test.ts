// Review gate fixes after RG-1's review (BLOCK), findings 1–2: report order, one review per commit. Finding 3 is in
// review-fixes-session.test.ts, findings 4–7 in review-fixes-verdicts.test.ts.
import { createMockExtensionApi, fakeTmux, until } from "./helpers.ts";
import { child, commit, fixture, lead, registryDir, report, repo } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdirSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { deliverPendingReport, sendFinal, setOrderState, userClosedNote } from "../pi-extension/subagents/orders.ts";
import { queuedFiles, queueReport } from "../pi-extension/subagents/reports.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { runningSubagents } from "../pi-extension/subagents/state.ts";
import { isFinished } from "../pi-extension/subagents/panel.ts";
import { completionMessage } from "../pi-extension/subagents/watch.ts";
import { reviewGate, reviewNow, reviewStatus, reviewTrigger } from "../pi-extension/subagents/review.ts";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** A gate-launched reviewer of `review` that finished with `summary` (exit code 1 when `failed`). */
const finish = (review: any, summary: string, failed = false) => completionMessage(
  { id: `r-${review.id}`, name: "review-api", task: "", surface: "", startTime: 0, interactive: false, sessionFile: join(fixture.root, `${review.id}.jsonl`), registryDir: registryDir(), review, statusState: createStatusState({ startTimeMs: 0 }) } as any,
  { name: "review-api", task: "", summary, exitCode: failed ? 1 : 0, elapsed: 1 },
);
const reviewsJson = () => (existsSync(join(registryDir(), "reviews.json")) ? JSON.parse(readFileSync(join(registryDir(), "reviews.json"), "utf8")) : { decisions: {}, reviews: {} });

describe("finding 1: a held report keeps its place", () => {
  it("a later report and the close note of the SAME child wait behind the held one; lastReport ends on the newest", async () => {
    const { contents, dialogs, keys } = lead({ ui: true });
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    setOrderState(api, "wo-2", "accepted", "Goal: next");
    reviewGate.mode = "ask";
    queueReport(api.sessionFile, report(sha, "done", "wo-1"));
    queueReport(api.sessionFile, report(sha, "partial", "wo-2"));
    deliverPendingReport(api);
    await until(() => dialogs.length === 1, "the dialog for wo-1");
    // The child closes meanwhile: its saved close note waits too.
    sendFinal(api.sessionFile, userClosedNote(api, { name: "api", task: "", summary: "", exitCode: 0, elapsed: 1 })!);
    deliverPendingReport(api);
    await wait(50);
    assert.deepEqual(contents(), [], "nothing overtakes the held report");
    keys.push("s");
    await until(() => contents().length === 3, "all three, in order");
    assert.deepEqual(contents().map((text) => text.match(/reports on (wo-\d)|closed by the user/)?.[0]), ["reports on wo-1", "reports on wo-2", "closed by the user"]);
    assert.match(contents()[0], /Review skipped by user\.$/);
    assert.equal(api.lastReport.re, "wo-2");
  });

  it("RG-1b: released while the lead is busy, the saved quiet close note still lands after the held reports", async () => {
    const { contents, dialogs, keys, lead: session } = lead({ ui: true });
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    setOrderState(api, "wo-2", "accepted", "Goal: next");
    reviewGate.mode = "ask";
    queueReport(api.sessionFile, report(sha, "done", "wo-1"));
    queueReport(api.sessionFile, report(sha, "partial", "wo-2"));
    deliverPendingReport(api);
    await until(() => dialogs.length === 1, "the dialog for wo-1");
    sendFinal(api.sessionFile, userClosedNote(api, { name: "api", task: "", summary: "", exitCode: 0, elapsed: 1 })!);
    session.start(); // the lead is busy when the user decides
    keys.push("s");
    await wait(100);
    assert.deepEqual(contents(), [], "the quiet close note does not overtake the reports a busy lead can't take yet");
    session.settle();
    await until(() => session.entries.length === 3, "all three in the lead session");
    assert.deepEqual(session.entries.map((entry) => String(entry.content).match(/reports on (wo-\d)|closed by the user/)?.[0]), ["reports on wo-1", "reports on wo-2", "closed by the user"]);
  });
});

describe("finding 2: one review per commit", () => {
  it("ask: two orders reporting the same commit get one dialog, one reviewer, and its id on both", async () => {
    const { contents, dialogs, keys, launches } = lead({ ui: true });
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    setOrderState(api, "wo-2", "accepted", "Goal: next");
    reviewGate.mode = "ask";
    queueReport(api.sessionFile, report(sha, "done", "wo-1"));
    queueReport(api.sessionFile, report(sha, "done", "wo-2"));
    keys.push("\r");
    deliverPendingReport(api);
    await until(() => contents().length === 2, "both reports");
    await wait(1700); // past another batch window: no second dialog
    assert.equal(dialogs.length, 1);
    assert.equal(launches.length, 1);
    for (const text of contents()) assert.match(text, /\n\nReview rv-1 started \(review-api\); wait for its verdict before merging\.$/);
  });

  it("always: the second report of a commit under review carries the wait line too", async () => {
    const { contents, launches } = lead();
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    setOrderState(api, "wo-2", "accepted", "Goal: next");
    reviewGate.mode = "always";
    queueReport(api.sessionFile, report(sha, "done", "wo-1"));
    deliverPendingReport(api);
    await until(() => contents().length === 1, "wo-1");
    queueReport(api.sessionFile, report(sha, "done", "wo-2"));
    deliverPendingReport(api);
    await until(() => contents().length === 2, "wo-2");
    assert.equal(launches.length, 1);
    assert.match(contents()[1], /reports on wo-2[\s\S]*\n\nReview rv-1 started \(review-api\); wait for its verdict before merging\.$/);
  });

  it("two records of the same child (an old launch and a reopen) share one decision in flight", async () => {
    const { contents, dialogs, keys, launches } = lead({ ui: true });
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    const reopened = { ...api, id: "api-2", sessionFile: join(fixture.root, "api-2.jsonl"), orders: undefined };
    setOrderState(reopened, "wo-2", "accepted", "Goal: next");
    reviewGate.mode = "ask";
    queueReport(api.sessionFile, report(sha, "done", "wo-1"));
    queueReport(reopened.sessionFile, report(sha, "done", "wo-2"));
    deliverPendingReport(api);
    deliverPendingReport(reopened);
    keys.push("\r");
    await until(() => contents().length === 2, "both reports");
    assert.equal(dialogs.length, 1);
    assert.equal(launches.length, 1);
    for (const text of contents()) assert.match(text, /Review rv-1 started/);
  });
});

