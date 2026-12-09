// Review gate (review.ts): trigger (2a–2e), ask and auto, batch dialog, held reports across a restart.
import { until } from "./helpers.ts";
import { child, commit, lead, report, repo } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { closeNote, deliverPendingReport, dropHandoffs, userClosedNote } from "../pi-extension/subagents/orders.ts";
import { queuedFiles, queueReport } from "../pi-extension/subagents/reports.ts";
import { writeSubagentLoadout } from "../pi-extension/subagents/session.ts";
import { forgetReviewStores, reviewGate, reviewHoldsClose, reviewStatus, reviewTrigger } from "../pi-extension/subagents/review.ts";

describe("review trigger (2a–2e)", () => {
  it("qualifies a done report of a writing persistent child with new commits, and says why others don't", () => {
    lead();
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    const found = reviewTrigger(api, report(sha), false);
    assert.equal(typeof found, "object");
    assert.deepEqual((({ sha: s, base: b, commits, files, added, deleted, goal, acceptance, round }) => ({ s, b, commits, files, added, deleted, goal, acceptance, round }))(found as any), {
      s: sha, b: base, commits: 2, files: 2, added: 2, deleted: 0, goal: "ship the odds endpoint", acceptance: "- npm test green\n- contract test passes", round: 1,
    });
    // 2a
    assert.equal(reviewTrigger(api, report(sha, "partial"), false), "status not done");
    assert.equal(reviewTrigger(api, report(sha), true), "late, cancelled or unknown order");
    assert.equal(reviewTrigger(api, { ...report(sha), status: "cancelled" }, false), "late, cancelled or unknown order");
    assert.equal(reviewTrigger(api, { ...report(sha), status: "unknown-order" }, false), "late, cancelled or unknown order");
    // 2b: the launch allowlist decides; read-only profiles never trigger (no review of a review).
    const readOnly = child("ro", cwd, base);
    writeSubagentLoadout(readOnly.sessionFile, { agent: "reviewer", toolAllowlist: "read,grep,find,ls,safe_bash,ask_question", model: null, thinking: null, systemPromptMode: null, identity: null, spawnable: null, autoExit: false, cwd, agentDir: null });
    assert.equal(reviewTrigger(readOnly, report(sha), false), "read-only profile");
    // 2c: one-shot children are out of v1.
    assert.equal(reviewTrigger(child("w", cwd, base, { agent: "worker", persistent: false }), report(sha), false), "one-shot child");
    // 2d
    assert.equal(reviewTrigger(api, { ...report(sha), fields: { status: "done" } }, false), "no commit in Branch/commit");
    assert.equal(reviewTrigger(api, report("abcdef1234567"), false), `commit abcdef1234567 not found in ${cwd}`);
    assert.equal(reviewTrigger(api, report(base), false), "no new commits");
    // No recorded base: the merge base with the default branch.
    assert.equal((reviewTrigger(child("nobase", cwd), report(sha), false) as any).base, base);
  });

  it("2e: a commit already reviewed or skipped doesn't ask again; a new one does", async () => {
    const { contents, launches } = lead();
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    reviewGate.mode = "always";
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => contents().length === 1, "the first report");
    assert.equal(reviewTrigger(api, report(sha), false), "commit already reviewed");
    const next = commit(cwd, "c.ts");
    assert.equal(typeof reviewTrigger(api, report(next), false), "object");
    assert.equal(launches.length, 1);
  });
});

describe("ask and auto", () => {
  it("always: the report goes on with the trailer; the reviewer gets goal, acceptance, range, contract; the row shows reviewing", async () => {
    const { contents, launches, sentMessages } = lead();
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    reviewGate.mode = "always";
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => contents().length === 1, "the report");
    assert.match(contents()[0], /^Sub-agent "api" \[.*\] reports on wo-1 \[[^\]]+\]:\n\nStatus: done[\s\S]*\n\nReview rv-1 started \(review-api\); wait for its verdict before merging\.$/);
    assert.equal(sentMessages[0].message.details.review, "Review rv-1 started (review-api); wait for its verdict before merging.");
    assert.equal(launches.length, 1);
    const [spec] = launches;
    assert.deepEqual([spec.name, spec.cwd, spec.review], ["review-api", cwd, { id: "rv-1", child: "api", re: "wo-1", sha }]);
    for (const part of ["review rv-1, round 1", "Goal: ship the odds endpoint", "- npm test green", `${base}..${sha}`, "GET /odds adds field `v`", "Merge verdict:"]) assert.ok(spec.task.includes(part), part);
    assert.equal(reviewStatus(api), "reviewing rv-1");
    assert.equal(queuedFiles(`${api.sessionFile}.reports`).length, 0, "delivered and confirmed");
  });

  it("ask: holds the report (file kept, order not unreported) until the user decides; s skips with its trailer", async () => {
    const { contents, dialogs, keys, launches } = lead({ ui: true });
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    reviewGate.mode = "ask";
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    deliverPendingReport(api); // the next watcher tick: still held, no second dialog
    await until(() => dialogs.length === 1, "the review dialog");
    assert.equal(contents().length, 0);
    assert.equal(queuedFiles(`${api.sessionFile}.reports`).length, 1, "the held report stays on disk");
    assert.equal(reviewStatus(api), "review?");
    assert.equal(reviewHoldsClose(api), true);
    // A close meanwhile doesn't list wo-1 as unreported: its report is held, not lost.
    const quiet = userClosedNote(api, { name: "api", task: "", summary: "", exitCode: 0, elapsed: 1 });
    assert.equal(closeNote(api, quiet), quiet);
    const [frame] = dialogs;
    assert.match(frame[0], /^╭ ◆ REVIEW\? · api · wo-1 · round 1 ─+╮$/);
    assert.ok(frame.some((line) => new RegExp(`pi-intent/x@${sha.slice(0, 7)} · 2 commits · 2 files \\+2 −0`).test(line)), frame.join("\n"));
    assert.ok(frame.some((line) => line.includes("Goal: ship the odds endpoint")));
    assert.match(frame.at(-1)!, /Enter review · e note · d diff · l lead(?: decides)? · s skip · a always.* mode ask ╯$/);
    // Up to 5 commits, one line each.
    assert.ok(frame.some((line) => / {2}\w{7} b\.ts/.test(line)) && frame.some((line) => / {2}\w{7} a\.ts/.test(line)), frame.join("\n"));
    keys.push("s");
    await until(() => contents().length === 1, "the report after the decision");
    assert.match(contents()[0], /\n\nReview skipped by user\.$/);
    assert.equal(launches.length, 0);
    assert.equal(reviewStatus(api), "review skipped");
  });

  it("ask: e adds a focus note for the reviewer, Enter starts the review", async () => {
    const { contents, keys, launches } = lead({ ui: true });
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    reviewGate.mode = "ask";
    keys.push("e", "check the cache invalidation", "\r");
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => contents().length === 1, "the report");
    assert.match(contents()[0], /Review rv-1 started \(review-api\); wait for its verdict before merging\.$/);
    assert.ok(launches[0].task.includes("Focus from the user: check the cache invalidation"));
  });

  it("ask: a always reviews this one and switches the gate to always", async () => {
    const { contents, keys, always, launches } = lead({ ui: true });
    const { cwd, base, sha } = repo();
    reviewGate.mode = "ask";
    keys.push("a");
    const api = child("api", cwd, base);
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => contents().length === 1, "the report");
    assert.deepEqual(always, ["always"]);
    assert.equal(launches.length, 1);
  });

  it("concurrent qualifying reports share one batch dialog: Enter reviews all", async () => {
    const { contents, dialogs, keys, launches } = lead({ ui: true });
    const a = repo("a");
    const b = repo("b");
    const api = child("api", a.cwd, a.base);
    const web = child("web", b.cwd, b.base);
    reviewGate.mode = "ask";
    queueReport(api.sessionFile, report(a.sha));
    queueReport(web.sessionFile, report(b.sha));
    deliverPendingReport(api);
    await new Promise((resolve) => setTimeout(resolve, 300)); // a watcher tick apart
    deliverPendingReport(web);
    keys.push("\r");
    await until(() => contents().length === 2, "both reports");
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0][0], /^╭ ◆ REVIEW\? · 2 finished children ─+╮$/);
    assert.match(dialogs[0].at(-1)!, /Enter (review )?all · R (one by one|each) · l lead( decides)? · s skip all · a always/);
    assert.deepEqual(launches.map((spec) => spec.name).sort(), ["review-api", "review-web"]);
    assert.deepEqual(contents().map((text) => text.match(/Review rv-\d started \((review-\w+)\)/)?.[1]).sort(), ["review-api", "review-web"]);
  });

  it("a reviewer that can't launch: the report goes on saying so, and the same commit can be reviewed again", async () => {
    const { contents } = lead();
    reviewGate.launch = async () => { throw new Error("tmux not available"); };
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    reviewGate.mode = "always";
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => contents().length === 1, "the report");
    assert.match(contents()[0], /\n\nReview rv-1 could not start: tmux not available\. \/flock review api retries\.$/);
    assert.equal(typeof reviewTrigger(api, report(sha), false), "object");
  });

  it("a decision survives a lead restart: the held report is delivered with its trailer, not asked again", async () => {
    const pi = lead();
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    reviewGate.mode = "always";
    pi.lead.start(); // busy: the decided report waits for the lead
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => pi.launches.length === 1, "the reviewer launch");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(pi.contents().length, 0);
    // Restart: memory gone, the file and reviews.json stay.
    forgetReviewStores();
    dropHandoffs();
    const restarted = lead();
    reviewGate.mode = "ask"; // would ask, if it asked again
    deliverPendingReport(api);
    await until(() => restarted.contents().length === 1, "the report after restart");
    assert.match(restarted.contents()[0], /Review rv-1 started \(review-api\)/);
    assert.equal(restarted.launches.length, 0, "no second review");
  });
});

