// Review gate fixes, round 2: a close never turns a queued report late, one active review per commit across the gate and
// manual review, a reload aborts a reviewer launch in its shell-ready delay, manual review needs only a commit.
import { createMockExtensionApi, fakeTmux, until } from "./helpers.ts";
import { child, commit, fixture, git, lead, report, repo } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { childOrders, deliverPendingReport, sendFinal, setOrderState } from "../pi-extension/subagents/orders.ts";
import { queuedFiles, queueReport } from "../pi-extension/subagents/reports.ts";
import { runningSubagents } from "../pi-extension/subagents/state.ts";
import { completionMessage } from "../pi-extension/subagents/watch.ts";
import { reviewGate, reviewNow, reviewTrigger } from "../pi-extension/subagents/review.ts";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("round 2, finding 1: closing a child behind a held report", () => {
  it("the real close path leaves a queued later report open, so it arrives as a report, not a late one", async () => {
    const { contents, dialogs, keys } = lead({ ui: true });
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    setOrderState(api, "wo-2", "accepted", "Goal: next");
    reviewGate.mode = "ask";
    queueReport(api.sessionFile, report(sha, "done", "wo-1"));
    queueReport(api.sessionFile, report(sha, "partial", "wo-2"));
    deliverPendingReport(api);
    await until(() => dialogs.length === 1, "the dialog for wo-1");
    // The pane closes: what the watcher sends for a user close (watch.ts reportWhenDone).
    sendFinal(api.sessionFile, completionMessage(api, { name: "api", task: "", summary: "", exitCode: 0, elapsed: 1 }));
    assert.equal(childOrders(api).get("wo-2")?.state, "accepted", "the close did not close wo-2");
    keys.push("s");
    await until(() => contents().length === 3, "wo-1, wo-2 and the close note");
    assert.match(contents()[1], /reports on wo-2/);
    assert.doesNotMatch(contents()[1], /late report/);
    assert.match(contents()[2], /closed by the user$/);
    assert.equal(api.lastReport.re, "wo-2");
  });
});

describe("round 2, finding 2: one active review per commit, gate and manual", () => {
  it("a done report waits for a manual review of its commit that is still launching, and carries how that went", async () => {
    const { contents, launches } = lead();
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    let fail!: (error: Error) => void;
    reviewGate.launch = (spec) => { launches.push(spec); return new Promise((_, reject) => { fail = reject; }); };
    const manual = reviewNow(api); // the checkout's HEAD is `sha`
    reviewGate.mode = "always";
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await wait(100);
    assert.deepEqual(contents(), [], "held while the shared review launches");
    assert.equal(launches.length, 1);
    fail(new Error("tmux gone"));
    await until(() => contents().length === 1, "the report");
    assert.match(contents()[0], /\n\nReview rv-1 could not start: tmux gone\. \/flock review api retries\.$/);
    assert.equal((await manual).ok, false);
  });

  it("a manual review of a commit under review joins it, and a report on it names the launched reviewer", async () => {
    const { sentMessages, launches } = lead();
    const contents = () => sentMessages.filter(({ message }) => message.customType === "subagent_report").map(({ message }) => message.content as string);
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    let launched!: () => void;
    reviewGate.launch = (spec) => { launches.push(spec); return new Promise((resolve) => { launched = () => resolve({ name: spec.name }); }); };
    const manual = reviewNow(api);
    reviewGate.mode = "always";
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await wait(50);
    launched();
    await until(() => contents().length === 1, "the report");
    assert.match(contents()[0], /\n\nReview rv-1 started \(review-api\); wait for its verdict before merging\.$/);
    assert.ok((await manual).ok);
    const again = await reviewNow(api);
    assert.match(again.text, /^Review rv-1 of api @\w{7} is already running \(review-api\)/);
    assert.equal(launches.length, 1, "one reviewer for the commit");
  });
});

describe("round 2, finding 3: a reload during the reviewer's shell-ready delay", () => {
  it("aborts the launch: its pane is closed, no command is sent, nothing is watched, the report stays held for the next session", async () => {
    fixture.tmux.restore();
    fixture.tmux = fakeTmux({ pane: null, tmux: "/tmp/fake-review,1,0", script: (LOG_ARGS) => `${LOG_ARGS}\ncase "$1" in split-window) echo "%42";; esac` });
    const delay = process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
    process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = "400";
    const pi = createMockExtensionApi();
    pi.api.getActiveTools = () => ["subagent"];
    (subagentsModule as any).default(pi.api);
    const sessionDir = join(fixture.root, "lead-sessions");
    mkdirSync(sessionDir, { recursive: true });
    pi.fire("session_start", {}, {
      cwd: fixture.root, hasUI: true, model: { provider: "openai", id: "default", reasoning: true }, isIdle: () => true,
      modelRegistry: { find: (provider: string, id: string) => ({ provider, id, reasoning: true }), hasConfiguredAuth: () => true, getError: () => undefined },
      sessionManager: { getSessionFile: () => join(sessionDir, "lead.jsonl"), getSessionDir: () => sessionDir, getSessionId: () => "lead", getBranch: () => [], getEntries: () => [] },
      ui: { notify() {}, setWidget() {}, setStatus() {}, custom: async () => {} },
    });
    try {
      const { cwd, base, sha } = repo();
      const api = child("api", cwd, base);
      reviewGate.mode = "always";
      queueReport(api.sessionFile, report(sha));
      deliverPendingReport(api);
      await until(() => fixture.tmux.calls().some((line) => line.startsWith("split-window")), "the reviewer's pane");
      pi.fire("session_shutdown", { type: "session_shutdown", reason: "reload" });
      await wait(700);
      const calls = fixture.tmux.calls();
      assert.ok(calls.includes("kill-pane -t %42"), calls.join("\n"));
      assert.equal(calls.some((line) => line.startsWith("send-keys")), false, "no reviewer command");
      assert.equal([...runningSubagents.values()].some((running) => running.agent === "reviewer"), false, "nothing watched");
      assert.equal(pi.sentMessages.filter(({ message }) => message.customType === "subagent_report").length, 0);
      assert.equal(queuedFiles(`${api.sessionFile}.reports`).length, 1, "the report waits for the next session");
    } finally {
      if (delay === undefined) delete process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
      else process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = delay;
    }
  });
});

describe("round 2, finding 4: manual review needs only a commit", () => {
  it("HEAD at the default branch's tip: the commit's own patch; the automatic trigger stays strict", async () => {
    const { launches } = lead();
    const cwd = join(fixture.root, "tip");
    mkdirSync(cwd, { recursive: true });
    git(cwd, "init", "-q", "-b", "main");
    commit(cwd, "README.md");
    const head = commit(cwd, "a.ts");
    const api = child("api", cwd);
    const result = await reviewNow(api);
    assert.ok(result.ok, result.text);
    assert.equal(launches[0].review.sha, head);
    const parent = git(cwd, "rev-parse", `${head}^`);
    assert.ok(launches[0].task.includes(`review \`git diff ${parent} ${head}\``), launches[0].task);
    assert.ok(launches[0].task.includes("nothing past the default branch"));
    assert.equal(reviewTrigger(api, report(head), false), "no new commits");
  });

  it("a clean --no-ff merge at the default branch's tip: the reviewer gets the first-parent diff that sized it, not `git show`", async () => {
    const { launches } = lead();
    const cwd = join(fixture.root, "merge");
    mkdirSync(cwd, { recursive: true });
    git(cwd, "init", "-q", "-b", "main");
    const before = commit(cwd, "README.md");
    git(cwd, "checkout", "-qb", "feature");
    commit(cwd, "a.ts");
    commit(cwd, "b.ts");
    git(cwd, "checkout", "-q", "main");
    git(cwd, "merge", "-q", "--no-ff", "-m", "merge feature", "feature");
    const merge = git(cwd, "rev-parse", "HEAD");
    assert.equal(git(cwd, "show", "--format=", merge), "", "git show has no patch for a clean merge");
    const result = await reviewNow(child("api", cwd));
    assert.ok(result.ok, result.text);
    const { task } = launches[0];
    assert.ok(task.includes(`review \`git diff ${before} ${merge}\``), task);
    assert.doesNotMatch(task, /git show/);
    assert.match(git(cwd, "diff", "--stat", before, merge), /a\.ts[\s\S]*b\.ts/, "the diff it names has both files");
  });

  it("no default ref (a `trunk` repo): the parent patch, or a root commit against the empty tree", async () => {
    const { launches } = lead();
    const cwd = join(fixture.root, "trunk");
    mkdirSync(cwd, { recursive: true });
    git(cwd, "init", "-q", "-b", "trunk");
    const root = commit(cwd, "README.md");
    const api = child("api", cwd);
    assert.ok((await reviewNow(api)).ok);
    assert.equal(launches[0].review.sha, root);
    assert.ok(launches[0].task.includes(`a root commit, diffed against the empty tree`), launches[0].task);
    assert.ok(launches[0].task.includes(`review \`git diff 4b825dc642cb6eb9a060e54bf8d69288fbee4904 ${root}\``), launches[0].task);
    const next = commit(cwd, "b.ts");
    const web = child("web", cwd);
    assert.ok((await reviewNow(web)).ok);
    assert.equal(launches[1].review.sha, next);
    assert.equal(reviewTrigger(web, report(next), false), "no base commit (worktree start or default branch)");
  });
});
