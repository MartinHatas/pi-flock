// Review gate (review.ts): trigger, ask/auto, batch dialog, rounds, verdicts, autoclose, mode switch, manual review.
import { createTestDir, createMockExtensionApi, fakeTmux, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { afterEach, before, beforeEach, describe, it } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ExtensionEditorComponent, initTheme } from "@earendil-works/pi-coding-agent";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { childOrders, closeNote, deliverPendingReport, dropHandoffs, setOrderState, userClosedNote } from "../pi-extension/subagents/orders.ts";
import { parseReportFields } from "../pi-extension/subagents/child-report.ts";
import { queuedFiles, queueReport } from "../pi-extension/subagents/reports.ts";
import { registerName, writeSubagentLoadout } from "../pi-extension/subagents/session.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { live, runningSubagents } from "../pi-extension/subagents/state.ts";
import { isFinished } from "../pi-extension/subagents/panel.ts";
import { completionMessage } from "../pi-extension/subagents/watch.ts";
import { forgetReviewStores, parseReview, reviewGate, reviewHoldsClose, reviewStatus, reviewTrigger } from "../pi-extension/subagents/review.ts";
import { keyEnabled } from "../pi-extension/subagents/flock-dashboard.ts";
import { runFlock, toggleFlock } from "../pi-extension/subagents/flock-command.ts";

before(() => initTheme());
const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

let root = "";
let tmux: ReturnType<typeof fakeTmux>;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=Pi Test", "-c", "user.email=pi-test@example.invalid", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
/** One more commit on the checkout's current branch; returns its sha. */
const commit = (cwd: string, file: string) => {
  writeFileSync(join(cwd, file), `${file}\n`);
  git(cwd, "add", file);
  git(cwd, "commit", "-qm", file);
  return git(cwd, "rev-parse", "HEAD");
};

/** A repo: `main` at `base`, then branch `pi-intent/x` with two commits (`sha`). */
function repo(name = "repo") {
  const cwd = join(root, name);
  mkdirSync(cwd, { recursive: true });
  git(cwd, "init", "-q", "-b", "main");
  const base = commit(cwd, "README.md");
  git(cwd, "checkout", "-qb", "pi-intent/x");
  commit(cwd, "a.ts");
  const sha = commit(cwd, "b.ts");
  return { cwd, base, sha };
}

const registryDir = () => join(root, "artifacts");
/** A persistent `repo` child working in `cwd`, registered with its worktree base. */
function child(name: string, cwd: string, base?: string, overrides: Record<string, unknown> = {}): any {
  const sessionFile = join(root, `${name}.jsonl`);
  registerName(registryDir(), name, { sessionFile, sessionId: null, lastOrder: 1, ...(base ? { base } : {}) });
  const running = {
    id: name, name, agent: "repo", task: "", surface: `%${name.length}`, startTime: 0, interactive: true, persistent: true,
    sessionFile, registryDir: registryDir(), cwd, statusState: createStatusState({ startTimeMs: 0 }), ...overrides,
  };
  setOrderState(running, "wo-1", "accepted", "Goal: ship the odds endpoint\n\nScope: api\n\n## Acceptance\n- npm test green\n- contract test passes\n");
  return running;
}

const report = (sha: string, status = "done", re = "wo-1") => {
  const text = `Status: ${status}\nChanges: x\nBranch/commit: pi-intent/x@${sha}\nContract changes: GET /odds adds field \`v\``;
  return { v: 2 as const, re, state: "report" as const, report: text, aborted: false, fields: parseReportFields(text) };
};

/** The lead with flock's extension loaded; reviewer launches recorded, not run. */
function lead(opts: { ui?: boolean } = {}) {
  const pi = createMockExtensionApi();
  (subagentsModule as any).default(pi.api);
  pi.startSession();
  const launches: any[] = [];
  reviewGate.launch = async (spec) => { launches.push(spec); return `${spec.name}`; };
  const always: string[] = [];
  reviewGate.always = () => { always.push("auto"); reviewGate.mode = "auto"; };
  const dialogs: string[][] = [];
  const keys: string[] = [];
  if (opts.ui) {
    pi.lead.ctx.hasUI = true;
    (pi.lead.ctx.ui as any).custom = (factory: Function) => new Promise((done) => {
      const component = factory({ terminal: { rows: 60 }, requestRender() {} }, {}, {}, done);
      if (component instanceof ExtensionEditorComponent) return done(keys.shift());
      dialogs.push(component.render(90).map(strip));
      // A key the test hasn't queued yet: wait for it.
      const press = () => (keys.length ? component.handleInput(keys.shift()!) : setTimeout(press, 10));
      press();
    });
  }
  const contents = () => pi.sentMessages.map(({ message }) => message.content as string);
  return { ...pi, launches, always, dialogs, keys, contents };
}

beforeEach(() => {
  root = createTestDir("pi-review-");
  tmux = fakeTmux({ pane: null, script: () => "exit 0" });
  forgetReviewStores();
  dropHandoffs();
});
afterEach(() => {
  reviewGate.mode = "off";
  runningSubagents.clear();
  dropHandoffs();
  tmux.restore();
  rmSync(root, { recursive: true, force: true });
});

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
    reviewGate.mode = "auto";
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
  it("auto: the report goes on with the trailer; the reviewer gets goal, acceptance, range, contract; the row shows reviewing", async () => {
    const { contents, launches, sentMessages } = lead();
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    reviewGate.mode = "auto";
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => contents().length === 1, "the report");
    assert.match(contents()[0], /^Sub-agent "api" \[.*\] reports on wo-1 \[[^\]]+\]:\n\nStatus: done[\s\S]*\n\nReview rv-1 started \(review-api\); wait for its verdict before merging\.$/);
    assert.equal(sentMessages[0].message.details.review, "Review rv-1 started (review-api); wait for its verdict before merging.");
    assert.equal(launches.length, 1);
    const [spec] = launches;
    assert.deepEqual([spec.name, spec.cwd, spec.review], ["review-api", cwd, { id: "rv-1", child: "api", re: "wo-1", sha }]);
    for (const part of ["review rv-1, round 1", "Goal: ship the odds endpoint", "- npm test green", `${base}..${sha}`, "GET /odds adds field `v`", "Merge verdict:"]) assert.ok(spec.task.includes(part), part);
    assert.equal(reviewStatus(api), "reviewing");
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
    assert.equal(reviewStatus(api), "review pending");
    assert.equal(reviewHoldsClose(api), true);
    // A close meanwhile doesn't list wo-1 as unreported: its report is held, not lost.
    const quiet = userClosedNote(api, { name: "api", task: "", summary: "", exitCode: 0, elapsed: 1 });
    assert.equal(closeNote(api, quiet), quiet);
    const [frame] = dialogs;
    assert.match(frame[0], /^╭ ◆ REVIEW · api · wo-1 ─+╮$/);
    assert.ok(frame.some((line) => new RegExp(`pi-intent/x@${sha.slice(0, 7)} · 2 commits · 2 files \\+2 −0`).test(line)), frame.join("\n"));
    assert.ok(frame.some((line) => line.includes("Goal: ship the odds endpoint")));
    assert.match(frame.at(-1)!, /Enter review · e note · s skip · a always/);
    keys.push("s");
    await until(() => contents().length === 1, "the report after the decision");
    assert.match(contents()[0], /\n\nReview skipped by user\.$/);
    assert.equal(launches.length, 0);
    assert.equal(reviewStatus(api), undefined);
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

  it("ask: a always reviews this one and switches the gate to auto", async () => {
    const { contents, keys, always, launches } = lead({ ui: true });
    const { cwd, base, sha } = repo();
    reviewGate.mode = "ask";
    keys.push("a");
    const api = child("api", cwd, base);
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => contents().length === 1, "the report");
    assert.deepEqual(always, ["auto"]);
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
    assert.match(dialogs[0][0], /^╭ ◆ REVIEW · 2 finished children ─+╮$/);
    assert.match(dialogs[0].at(-1)!, /Enter review all · R one by one · s skip all · a always/);
    assert.deepEqual(launches.map((spec) => spec.name).sort(), ["review-api", "review-web"]);
    assert.deepEqual(contents().map((text) => text.match(/Review rv-\d started \((review-\w+)\)/)?.[1]).sort(), ["review-api", "review-web"]);
  });

  it("a reviewer that can't launch: the report goes on saying so, and the same commit can be reviewed again", async () => {
    const { contents } = lead();
    reviewGate.launch = async () => { throw new Error("tmux not available"); };
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    reviewGate.mode = "auto";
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
    reviewGate.mode = "auto";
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

describe("no recursion, rounds, verdicts", () => {
  it("a reviewer's own result is tagged with its verdict, never gated; BLOCK and P1 count toward the next round's findings", async () => {
    const { contents, launches } = lead();
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    reviewGate.mode = "auto";
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => contents().length === 1, "the gated report");
    const reviewer: any = { id: "r1", name: "review-api", agent: "reviewer", task: "", surface: "%9", startTime: 0, interactive: false, persistent: false, sessionFile: join(root, "r.jsonl"), registryDir: registryDir(), cwd, review: launches[0].review, statusState: createStatusState({ startTimeMs: 0 }) };
    // A done report from the reviewer itself never starts a review of a review.
    queueReport(reviewer.sessionFile, { ...report(sha), re: undefined });
    deliverPendingReport(reviewer);
    await until(() => contents().length === 2, "the reviewer's report");
    assert.doesNotMatch(contents()[1], /Review rv-/);
    assert.equal(launches.length, 1);
    const summary = "## Review\n- Correct: tests\n- Finding: P0, cache never invalidated, api.ts:12\n- **Finding:** P1, missing test\n- Finding: P2, naming\n- Merge verdict: **BLOCK**";
    const final = completionMessage(reviewer, { name: "review-api", task: "", summary, exitCode: 0, elapsed: 60 });
    assert.match(final.message.content, new RegExp(`^Review rv-1 of api wo-1 @${sha.slice(0, 7)}: BLOCK · 1 P0 · 1 P1\n\nSub-agent "review-api" completed`));
    assert.equal(final.message.details.review.verdict, "BLOCK");
    assert.equal(reviewStatus(api), "reviewed: BLOCK");
    // Round 2 carries round 1's verdict and findings.
    const fixed = commit(cwd, "fix.ts");
    const next = reviewTrigger(api, report(fixed), false) as any;
    assert.equal(next.round, 2);
    assert.equal(next.previous.id, "rv-1");
  });

  it("auto falls back to ask after three rounds for the same child", async () => {
    const { contents, dialogs, keys, launches } = lead({ ui: true });
    const { cwd, base } = repo();
    const api = child("api", cwd, base);
    reviewGate.mode = "auto";
    for (let round = 1; round <= 3; round++) {
      const sha = commit(cwd, `fix-${round}.ts`);
      // Each fix comes as a new order: a second report on a closed order would be late.
      setOrderState(api, `wo-${round}`, "accepted", "Goal: fix the findings");
      queueReport(api.sessionFile, report(sha, "done", `wo-${round}`));
      deliverPendingReport(api);
      await until(() => launches.length === round, `round ${round}`);
      await until(() => contents().length === round, `report ${round}`);
      const reviewer: any = { name: `review-api`, registryDir: registryDir(), review: launches[round - 1].review };
      completionMessage({ ...reviewer, id: `r${round}`, task: "", surface: "", startTime: 0, sessionFile: join(root, `r${round}.jsonl`), interactive: false, statusState: createStatusState({ startTimeMs: 0 }) }, { name: "review-api", task: "", summary: "- Finding: P1, still broken\n- Merge verdict: OK with notes", exitCode: 0, elapsed: 1 });
      if (round > 1) assert.ok(launches[round - 1].task.includes(`Previous review rv-${round - 1} (round ${round - 1}): OK with notes · 0 P0 · 1 P1`), launches[round - 1].task);
      if (round > 1) assert.ok(launches[round - 1].task.includes("- Finding: P1, still broken"));
    }
    assert.equal(dialogs.length, 0, "rounds 1–3 run without asking");
    const fourth = commit(cwd, "fix-4.ts");
    setOrderState(api, "wo-4", "accepted", "Goal: fix the findings");
    queueReport(api.sessionFile, report(fourth, "done", "wo-4"));
    deliverPendingReport(api);
    await until(() => dialogs.length === 1, "round 4 asks");
    assert.match(dialogs[0][0], /REVIEW · api · wo-4 · round 4, auto paused/);
    assert.ok(dialogs[0].some((line) => line.includes("Round 4 · previous OK with notes · 0 P0 · 1 P1")));
    keys.push("\r");
    await until(() => contents().length === 4, "report 4");
    assert.equal(launches.length, 4);
  });

  it("parses verdicts tolerantly; an unknown one is shown as such", () => {
    assert.deepEqual(parseReview("- Merge verdict: OK"), { verdict: "OK", raw: "OK", p0: 0, p1: 0, findings: [] });
    assert.deepEqual(parseReview("Merge verdict: OK with notes (minor)").verdict, "OK with notes");
    assert.deepEqual(parseReview("**Merge verdict:** `BLOCK` — see P0").verdict, "BLOCK");
    const mixed = parseReview("## Review\n- Finding: P0/P1/P2, issue, location\n1. [P1] retry loop unbounded\n- P0: secrets logged\n### P2 nit\nNo verdict here");
    assert.deepEqual([mixed.verdict, mixed.p0, mixed.p1, mixed.findings], ["unknown", 1, 1, ["[P1] retry loop unbounded", "P0: secrets logged"]]);
    assert.deepEqual(parseReview("Merge verdict: needs work"), { verdict: "unknown", raw: "needs work", p0: 0, p1: 0, findings: [] });
  });
});

/** The child still has an accepted or queued order. */
const childOpen = (running: any) => [...childOrders(running).values()].some(({ state }) => state === "accepted" || state === "queued");

describe("autoclose and the panel", () => {
  it("keeps a done child open while its review is pending or running, and when the verdict is BLOCK", async () => {
    const { launches } = lead();
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    setOrderState(api, "wo-1", "reported");
    api.lastReport = { re: "wo-1", status: "done", chip: "done", text: "" };
    assert.equal(isFinished(api, "done"), true, "no review: finished");
    setOrderState(api, "wo-2", "accepted", "Goal: more");
    reviewGate.mode = "auto";
    queueReport(api.sessionFile, report(sha, "done", "wo-2"));
    deliverPendingReport(api);
    await until(() => launches.length === 1, "the reviewer");
    await until(() => !childOpen(api), "wo-2 reported");
    assert.equal(isFinished(api, "done"), false, "reviewing");
    const reviewer: any = { id: "r", name: "review-api", task: "", surface: "", startTime: 0, sessionFile: join(root, "r.jsonl"), registryDir: registryDir(), review: launches[0].review, interactive: false, statusState: createStatusState({ startTimeMs: 0 }) };
    completionMessage(reviewer, { name: "review-api", task: "", summary: "Merge verdict: BLOCK", exitCode: 0, elapsed: 1 });
    assert.equal(isFinished(api, "done"), false, "BLOCK never autocloses");
    const next = commit(cwd, "fix.ts");
    setOrderState(api, "wo-3", "accepted", "Goal: fix");
    queueReport(api.sessionFile, report(next, "done", "wo-3"));
    deliverPendingReport(api);
    await until(() => launches.length === 2, "round 2");
    await until(() => !childOpen(api), "wo-3 reported");
    completionMessage({ ...reviewer, review: launches[1].review }, { name: "review-api", task: "", summary: "Merge verdict: OK", exitCode: 0, elapsed: 1 });
    assert.equal(reviewStatus(api), "reviewed: OK");
    assert.equal(isFinished(api, "done"), true);
  });

  it("a reviewer that ended while the lead was away is lost on restart, not reviewing forever", async () => {
    const { launches } = lead();
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    reviewGate.mode = "auto";
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => launches.length === 1, "the reviewer");
    const { reconcileReviews } = await import("../pi-extension/subagents/review.ts");
    reconcileReviews(registryDir(), new Set(["api"]));
    assert.equal(reviewStatus(api), undefined);
    assert.equal(reviewHoldsClose(api), false);
  });
});

describe("mode switch and manual review", () => {
  function boot(branch: any[], tools = ["subagent"]) {
    const pi = createMockExtensionApi();
    let active = tools;
    const entries: any[] = [];
    const notes: string[] = [];
    pi.api.getActiveTools = () => active;
    pi.api.setActiveTools = (names: string[]) => { active = names; };
    pi.api.appendEntry = (customType: string, data: any) => entries.push({ customType, data });
    (subagentsModule as any).default(pi.api);
    const ctx = { hasUI: true, ui: { notify: (text: string) => notes.push(text), setWidget() {}, setStatus() {} }, sessionManager: { getBranch: () => branch, getEntries: () => [] } };
    pi.fire("session_start", {}, ctx);
    const flock = (args: string) => pi.registeredCommands.find((c) => c.name === "flock").handler(args, ctx);
    return { ...pi, entries, notes, ctx, flock };
  }

  it("defaults to ask with flock on, off with flock off; persists /flock review and Ctrl+Alt+R cycles", async () => {
    boot([]);
    assert.equal(reviewGate.mode, "ask");
    boot([{ type: "custom", customType: "flock-review", data: { mode: "auto" } }]);
    assert.equal(reviewGate.mode, "auto");
    boot([{ type: "custom", customType: "subagents-orchestrate", data: { on: false } }, { type: "custom", customType: "flock-review", data: { mode: "auto" } }], []);
    assert.equal(reviewGate.mode, "off", "off while flock is off");

    const lead = boot([]);
    await lead.flock("review off");
    assert.equal(reviewGate.mode, "off");
    await lead.registeredShortcuts.get("ctrl+alt+r").handler(lead.ctx);
    assert.equal(reviewGate.mode, "ask");
    await lead.registeredShortcuts.get("ctrl+alt+r").handler(lead.ctx);
    assert.equal(reviewGate.mode, "auto");
    assert.deepEqual(lead.entries.map((entry) => [entry.customType, entry.data.mode]), [["flock-review", "off"], ["flock-review", "ask"], ["flock-review", "auto"]]);
    await lead.flock("off");
    assert.equal(reviewGate.mode, "off");
    await lead.flock("review ask");
    assert.equal(lead.notes.at(-1), "The review gate requires flock mode in the parent pane.");
    await lead.flock("on");
    assert.equal(reviewGate.mode, "auto", "the choice comes back with flock mode");
  });

  it("/flock review <child> reviews its last report's commit in any mode and leaves the lead a quiet note", async () => {
    const pi = boot([]);
    const launches: any[] = [];
    reviewGate.launch = async (spec) => { launches.push(spec); return spec.name; };
    await pi.flock("review off");
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    runningSubagents.set("api", api);
    await pi.flock("review api");
    assert.match(pi.notes.at(-1)!, /api has no report to review yet/);
    // Status partial and a commit already reviewed don't matter here: only a commit is needed.
    api.lastReport = { re: "wo-1", status: "partial", chip: "partial", text: report(sha, "partial").report };
    await pi.flock("review api");
    assert.equal(launches.length, 1);
    assert.match(pi.notes.at(-1)!, new RegExp(`^You started review rv-1 of "api" order 1 @${sha.slice(0, 7)} \\(review-api\\)`));
    const note = pi.sentMessages.at(-1);
    assert.deepEqual([note.message.customType, note.options.triggerTurn], ["flock_review", false]);
    assert.equal(reviewStatus(api), "reviewing");
  });

  it("dashboard: v cycles the gate (flock on), r reviews the selected live child with a report", async () => {
    const view: any = { flockOn: true, autoSpawn: false, children: [] };
    const reported = { name: "api", queued: [], questions: [], reminded: false, glyph: "", identity: "", status: "", report: { chip: "", text: "Status: done" } };
    assert.equal(keyEnabled("review", view, undefined), true);
    assert.equal(keyEnabled("review", { ...view, flockOn: false }, undefined), false);
    assert.equal(keyEnabled("reviewNow", view, reported), true);
    assert.equal(keyEnabled("reviewNow", view, { ...reported, report: undefined }), false);
    assert.equal(keyEnabled("reviewNow", view, { ...reported, closed: true }), false);
    const calls: string[] = [];
    const host: any = {
      state: () => ({ children: [], flockOn: true, autoSpawn: false, reviewMode: "ask" }),
      setReview: (_ctx: unknown, mode: string) => calls.push(`mode ${mode}`),
      reviewChild: async (_ctx: unknown, name: string) => { calls.push(`review ${name}`); },
    };
    const ctx: any = { ui: { notify: (text: string) => calls.push(text) } };
    await toggleFlock(ctx, host, "review");
    await runFlock("review auto", ctx, host);
    await runFlock("review api", ctx, host);
    await runFlock("review", ctx, host);
    assert.deepEqual(calls, ["mode auto", "mode auto", "review api", "Review gate: ask. /flock review off|ask|auto, or /flock review <child> to review its last reported commit now."]);
  });
});

describe("the reviewer launch", () => {
  it("launches `reviewer` in the child's checkout with its profile's model, no approval preview, registered and watched", async () => {
    tmux.restore();
    tmux = fakeTmux({ pane: null, tmux: "/tmp/fake-review,1,0", script: (LOG_ARGS) => `${LOG_ARGS}\ncase "$1" in split-window) echo "%42";; esac` });
    const restoreDelay = process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
    process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = "0";
    const pi = createMockExtensionApi();
    pi.api.getActiveTools = () => ["subagent"];
    (subagentsModule as any).default(pi.api);
    const sessionDir = join(root, "lead-sessions");
    mkdirSync(sessionDir, { recursive: true });
    let previews = 0;
    const ctx: any = {
      cwd: root, hasUI: true, model: { provider: "openai", id: "default", reasoning: true },
      modelRegistry: { find: (provider: string, id: string) => ({ provider, id, reasoning: true }), hasConfiguredAuth: () => true, getError: () => undefined },
      sessionManager: { getSessionFile: () => join(sessionDir, "lead.jsonl"), getSessionDir: () => sessionDir, getSessionId: () => "lead", getBranch: () => [], getEntries: () => [] },
      ui: { notify() {}, setWidget() {}, setStatus() {}, custom: async () => { previews++; } },
    };
    pi.fire("session_start", {}, ctx);
    try {
      const { cwd, sha } = repo();
      registerName(join(sessionDir, "artifacts", "lead"), "review-api", { sessionFile: join(root, "old.jsonl"), sessionId: null });
      const name = await reviewGate.launch({ name: "review-api", cwd, task: "Review it", review: { id: "rv-1", child: "api", re: "wo-1", sha } });
      assert.equal(name, "review-api-2", "unique against every registered name");
      assert.equal(previews, 0, "the review decision is the approval");
      const reviewer = [...runningSubagents.values()].find((running) => running.name === name)!;
      assert.deepEqual([reviewer.agent, reviewer.persistent, reviewer.cwd, reviewer.review], ["reviewer", false, cwd, { id: "rv-1", child: "api", re: "wo-1", sha }]);
      assert.ok(tmux.calls().some((line) => line.startsWith(`split-window -d -c ${cwd}`)), tmux.text());
      const script = execFileSync("cat", [reviewer.launchScriptFile!], { encoding: "utf8" });
      assert.match(script, /--model 'openai-codex\/gpt-6\.2-sol:high'/);
      assert.match(script, /PI_SUBAGENT_AGENT='?reviewer/);
      // Its pane metadata carries the review, so a reloaded lead still tags its result.
      assert.ok(tmux.calls().some((line) => line.includes('"review":{"id":"rv-1"')), "pane metadata");
      reviewer.abortController?.abort();
    } finally {
      for (const running of runningSubagents.values()) running.abortController?.abort();
      if (restoreDelay === undefined) delete process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
      else process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = restoreDelay;
    }
  });
});

// The live ctx the gate reads is the last lead's; no test leaves one behind for the next file.
afterEach(() => { live.ctx = null; });
