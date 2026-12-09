// Review gate fixes after RG-1's review (BLOCK), finding 3: review work ends with the session. Split from
// review-fixes.test.ts: its dialogs wait out real batch windows (REVIEW_BATCH_WINDOW_MS), so it gets its own file.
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

describe("finding 3: review work ends with the session", () => {
  it("shutdown inside the batch window opens no dialog and decides nothing; the next session asks again", async () => {
    const first = lead({ ui: true });
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    reviewGate.mode = "ask";
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    first.fire("session_shutdown", { type: "session_shutdown", reason: "reload" });
    await wait(1800);
    assert.equal(first.dialogs.length, 0, "no dialog with the old session's context");
    assert.deepEqual(first.contents(), []);
    assert.equal(queuedFiles(`${api.sessionFile}.reports`).length, 1, "the report stays for recovery");
    assert.deepEqual(reviewsJson().decisions, {});
    const next = lead({ ui: true });
    reviewGate.mode = "ask";
    next.keys.push("s");
    deliverPendingReport(api);
    await until(() => next.contents().length === 1, "the report in the next session");
    assert.equal(next.dialogs.length, 1);
    assert.match(next.contents()[0], /Review skipped by user\.$/);
  });

  it("shutdown with the dialog open closes it undecided", async () => {
    const first = lead({ ui: true });
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    reviewGate.mode = "ask";
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => first.dialogs.length === 1, "the dialog");
    first.fire("session_shutdown", { type: "session_shutdown", reason: "quit" });
    await wait(100);
    assert.deepEqual(first.contents(), []);
    assert.equal(first.launches.length, 0);
    assert.deepEqual(reviewsJson().decisions, {});
    assert.equal(queuedFiles(`${api.sessionFile}.reports`).length, 1);
  });

  it("a dialog that fails decides once: the report goes on unreviewed, saying so, and is not asked again", async () => {
    const { contents, launches } = lead({ ui: true, failUi: true });
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    reviewGate.mode = "ask";
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => contents().length === 1, "the report");
    deliverPendingReport(api);
    await wait(1700);
    assert.equal(contents().length, 1);
    assert.match(contents()[0], /\n\nReview not decided: the review dialog failed \(terminal gone\)\. \/flock review api starts one\.$/);
    assert.equal(launches.length, 0);
  });
});

