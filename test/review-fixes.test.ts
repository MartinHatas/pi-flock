// Review gate fixes after RG-1's review (BLOCK): report order, one review per commit, shutdown, autoclose, failed
// reviewers, manual review after a reload, no review of a review.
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

describe("finding 4: autoclose sees every review and open findings", () => {
  it("an older review still running holds the child even when a newer manual review finished OK", async () => {
    const { launches, contents } = lead();
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    reviewGate.mode = "always";
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => contents().length === 1, "the report");
    // A newer commit reviewed by hand (the same commit would join rv-1 instead).
    const newer = commit(cwd, "newer.ts");
    api.lastReport = { ...api.lastReport, text: report(newer).report };
    assert.ok((await reviewNow(api)).ok);
    finish(launches[1].review, "- Merge verdict: OK");
    assert.equal(reviewStatus(api), "reviewing rv-1", "rv-1 still runs");
    assert.equal(isFinished(api, "done"), false);
    finish(launches[0].review, "- Merge verdict: OK");
    assert.equal(isFinished(api, "done"), true);
  });

  it("OK with notes and a P1 on its current commit holds it; a newer unreviewed commit does not inherit that", async () => {
    const { launches, contents } = lead();
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    reviewGate.mode = "always";
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => contents().length === 1, "the report");
    finish(launches[0].review, "- Finding: P1, missing test\n- Merge verdict: OK with notes");
    assert.equal(reviewStatus(api), "OK with notes 1·P1");
    assert.equal(isFinished(api, "done"), false, "the lead has a fix to send");
    // The fix lands as a new commit the gate doesn't review (off): the old findings are not about it.
    reviewGate.mode = "off";
    setOrderState(api, "wo-2", "accepted", "Goal: fix");
    queueReport(api.sessionFile, report(commit(cwd, "fix.ts"), "done", "wo-2"));
    deliverPendingReport(api);
    await until(() => contents().length === 2, "the fix report");
    assert.equal(isFinished(api, "done"), true);
    assert.equal(reviewStatus(api), undefined, "no chip from an older commit's review");
  });
});

describe("finding 5: a failed reviewer decides nothing", () => {
  it("a failed run that prints an OK verdict is FAILED, and its commit can be reviewed again", async () => {
    const { launches, contents } = lead();
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    reviewGate.mode = "always";
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => contents().length === 1, "the report");
    const final = finish(launches[0].review, "- Merge verdict: OK", true);
    assert.match(final.message.content, new RegExp(`^Review rv-1 of api wo-1 @${sha.slice(0, 7)}: FAILED · 0 P0 · 0 P1`));
    assert.equal(reviewStatus(api), "review failed");
    assert.equal(typeof reviewTrigger(api, report(sha), false), "object", "not reviewed");
  });
});

describe("finding 6: manual review after a lead reload", () => {
  it("takes the commit the registry kept for the last report, else the checkout's HEAD", async () => {
    const { contents, launches } = lead();
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => contents().length === 1 && queuedFiles(`${api.sessionFile}.reports`).length === 0, "the report confirmed");
    const head = commit(cwd, "later.ts");
    // After a reload: the reconnected record has no lastReport; the envelope is gone.
    const reloaded = child("api", cwd, base);
    registerAgain(reloaded, sha);
    assert.ok((await reviewNow(reloaded)).ok);
    assert.deepEqual([launches[0].review.sha, launches[0].review.re], [sha, "wo-1"]);
    // No report ever: the checkout's HEAD.
    const fresh = child("web", cwd, base);
    assert.ok((await reviewNow(fresh)).ok);
    assert.equal(launches[1].review.sha, head);
  });
});

/** The registry entry `child()` rewrote, with the last report's commit put back as the delivery saved it. */
function registerAgain(running: any, sha: string) {
  const file = join(registryDir(), "subagent-registry.json");
  const registry = JSON.parse(readFileSync(file, "utf8"));
  registry[running.name].lastReport = { re: "wo-1", status: "done", chip: "done", commit: sha, branch: "pi-intent/x" };
  writeFileSync(file, JSON.stringify(registry));
}

describe("finding 7: no review of a review", () => {
  it("a gate-launched reviewer's own done report never triggers, even from a writing profile", () => {
    lead();
    const { cwd, base, sha } = repo();
    const writing = child("review-api", cwd, base, { review: { id: "rv-1", child: "api", sha } });
    assert.equal(reviewTrigger(writing, report(sha), false), "reviewer child");
  });

  it("an overridden reviewer profile that can write or spawn is refused at launch", async () => {
    fixture.tmux.restore();
    fixture.tmux = fakeTmux({ pane: null, tmux: "/tmp/fake-review,1,0", script: (LOG_ARGS) => `${LOG_ARGS}\ncase "$1" in split-window) echo "%42";; esac` });
    const agents = join(process.env.PI_CODING_AGENT_DIR!, "agents");
    mkdirSync(agents, { recursive: true });
    const profile = join(agents, "reviewer.md");
    const pi = createMockExtensionApi();
    pi.api.getActiveTools = () => ["subagent"];
    (subagentsModule as any).default(pi.api);
    const sessionDir = join(fixture.root, "lead-sessions");
    mkdirSync(sessionDir, { recursive: true });
    pi.fire("session_start", {}, {
      cwd: fixture.root, hasUI: true, model: { provider: "openai", id: "default", reasoning: true },
      modelRegistry: { find: (provider: string, id: string) => ({ provider, id, reasoning: true }), hasConfiguredAuth: () => true, getError: () => undefined },
      sessionManager: { getSessionFile: () => join(sessionDir, "lead.jsonl"), getSessionDir: () => sessionDir, getSessionId: () => "lead", getBranch: () => [], getEntries: () => [] },
      ui: { notify() {}, setWidget() {}, setStatus() {}, custom: async () => {} },
    });
    const { cwd, sha } = repo();
    const launch = () => reviewGate.launch({ name: "review-api", cwd, task: "Review it", review: { id: "rv-1", child: "api", sha } });
    try {
      writeFileSync(profile, "---\nname: reviewer\ntools: read, grep, edit\nauto-exit: true\n---\nReview.\n");
      await assert.rejects(launch(), /the "reviewer" profile must be auto-exit and read-only .*; it has edit/);
      writeFileSync(profile, "---\nname: reviewer\ntools: read, grep\nauto-exit: false\n---\nReview.\n");
      await assert.rejects(launch(), /; it is not auto-exit/);
      writeFileSync(profile, "---\nname: reviewer\ntools: read, grep\nauto-exit: true\nsubagent_agents: repo\n---\nReview.\n");
      await assert.rejects(launch(), /; it can spawn agents/);
      assert.equal(runningSubagents.size, 0, "no pane");
    } finally {
      rmSync(profile, { force: true });
    }
  });
});
