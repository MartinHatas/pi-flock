// Review gate (review.ts): rounds, verdicts, no review of a review, autoclose, the mode switch, manual review, the launch.
import { createMockExtensionApi, fakeTmux, until } from "./helpers.ts";
import { child, commit, fixture, lead, registryDir, report, repo } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { childOrders, deliverPendingReport, setOrderState } from "../pi-extension/subagents/orders.ts";
import { queueReport } from "../pi-extension/subagents/reports.ts";
import { closedChildren, readSubagentLoadout, registerName, writeSubagentLoadout } from "../pi-extension/subagents/session.ts";
import { launchSubagent } from "../pi-extension/subagents/launch.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { runningSubagents } from "../pi-extension/subagents/state.ts";
import { dashboardView, isFinished } from "../pi-extension/subagents/panel.ts";
import { completionMessage } from "../pi-extension/subagents/watch.ts";
import { parseReview, reviewGate, reviewHoldsClose, reviewStatus, reviewTrigger } from "../pi-extension/subagents/review.ts";
import { keyEnabled } from "../pi-extension/subagents/flock-dashboard.ts";
import { runFlock, toggleFlock } from "../pi-extension/subagents/flock-command.ts";

describe("no recursion, rounds, verdicts", () => {
  it("a reviewer's own result is tagged with its verdict, never gated; BLOCK and P1 count toward the next round's findings", async () => {
    const { contents, launches } = lead();
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    reviewGate.mode = "always";
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => contents().length === 1, "the gated report");
    const reviewer: any = { id: "r1", name: "review-api", agent: "reviewer", task: "", surface: "%9", startTime: 0, interactive: false, persistent: false, sessionFile: join(fixture.root, "r.jsonl"), registryDir: registryDir(), cwd, review: launches[0].review, statusState: createStatusState({ startTimeMs: 0 }) };
    // A done report from the reviewer itself never starts a review of a review.
    queueReport(reviewer.sessionFile, { ...report(sha), re: undefined });
    deliverPendingReport(reviewer);
    await until(() => contents().length === 2, "the reviewer's report");
    assert.doesNotMatch(contents()[1], /Review rv-/);
    assert.equal(launches.length, 1);
    const summary = "## Review\n- Correct: tests\n- Finding: P0, cache never invalidated, api.ts:12\n- **Finding:** P1, missing test\n- Finding: P2, naming\n- Merge verdict: **BLOCK**";
    const final = completionMessage(reviewer, { name: "review-api", task: "", summary, exitCode: 0, elapsed: 60 });
    assert.match(final.message.content, new RegExp(`^Review rv-1 of api wo-1 @${sha.slice(0, 7)}: BLOCK · 1 P0 · 1 P1 · by github-copilot/gpt-6.2-sol\n\nSub-agent "review-api" completed`));
    assert.equal(final.message.details.review.verdict, "BLOCK");
    assert.equal(reviewStatus(api), "BLOCK 1·P0 1·P1");
    // Round 2 carries round 1's verdict and findings.
    const fixed = commit(cwd, "fix.ts");
    const next = reviewTrigger(api, report(fixed), false) as any;
    assert.equal(next.round, 2);
    assert.equal(next.previous.id, "rv-1");
  });

  it("always with unlimited rounds reviews every fix round without asking (RB-1)", async () => {
    const { contents, dialogs, launches } = lead({ ui: true });
    const { cwd, base } = repo();
    const api = child("api", cwd, base);
    reviewGate.mode = "always";
    reviewGate.maxRounds = Infinity;
    for (let round = 1; round <= 3; round++) {
      const sha = commit(cwd, `fix-${round}.ts`);
      // Each fix comes as a new order: a second report on a closed order would be late.
      setOrderState(api, `wo-${round}`, "accepted", "Goal: fix the findings");
      queueReport(api.sessionFile, report(sha, "done", `wo-${round}`));
      deliverPendingReport(api);
      await until(() => launches.length === round, `round ${round}`);
      await until(() => contents().length === round, `report ${round}`);
      const reviewer: any = { name: `review-api`, registryDir: registryDir(), review: launches[round - 1].review };
      completionMessage({ ...reviewer, id: `r${round}`, task: "", surface: "", startTime: 0, sessionFile: join(fixture.root, `r${round}.jsonl`), interactive: false, statusState: createStatusState({ startTimeMs: 0 }) }, { name: "review-api", task: "", summary: "- Finding: P1, still broken\n- Merge verdict: OK with notes", exitCode: 0, elapsed: 1 });
      if (round > 1) assert.ok(launches[round - 1].task.includes(`Previous review rv-${round - 1} (round ${round - 1}): OK with notes · 0 P0 · 1 P1`), launches[round - 1].task);
      if (round > 1) assert.ok(launches[round - 1].task.includes("- Finding: P1, still broken"));
    }
    const fourth = commit(cwd, "fix-4.ts");
    setOrderState(api, "wo-4", "accepted", "Goal: fix the findings");
    queueReport(api.sessionFile, report(fourth, "done", "wo-4"));
    deliverPendingReport(api);
    await until(() => contents().length === 4, "report 4");
    assert.equal(launches.length, 4);
    assert.equal(dialogs.length, 0, "no round asks");
    assert.match(contents()[3], /Review rv-4 started \(review-api\)/);
    assert.ok(launches[3].task.includes("round 4 of max unlimited"));
  });

  it("parses verdicts tolerantly; an unknown one is shown as such", () => {
    assert.deepEqual(parseReview("- Merge verdict: OK"), { verdict: "OK", raw: "OK", p0: 0, p1: 0, p2: 0, findings: [] });
    assert.deepEqual(parseReview("Merge verdict: OK with notes (minor)").verdict, "OK with notes");
    assert.deepEqual(parseReview("**Merge verdict:** `BLOCK` — see P0").verdict, "BLOCK");
    const mixed = parseReview("## Review\n- Finding: P0/P1/P2, issue, location\n1. [P1] retry loop unbounded\n- P0: secrets logged\n### P2 nit\nNo verdict here");
    assert.deepEqual([mixed.verdict, mixed.p0, mixed.p1, mixed.findings], ["unknown", 1, 1, ["[P1] retry loop unbounded", "P0: secrets logged"]]);
    assert.deepEqual(parseReview("Merge verdict: needs work"), { verdict: "unknown", raw: "needs work", p0: 0, p1: 0, p2: 0, findings: [] });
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
    reviewGate.mode = "always";
    reviewGate.maxRounds = 2;
    queueReport(api.sessionFile, report(sha, "done", "wo-2"));
    deliverPendingReport(api);
    await until(() => launches.length === 1, "the reviewer");
    await until(() => !childOpen(api), "wo-2 reported");
    assert.equal(isFinished(api, "done"), false, "reviewing");
    const reviewer: any = { id: "r", name: "review-api", task: "", surface: "", startTime: 0, sessionFile: join(fixture.root, "r.jsonl"), registryDir: registryDir(), review: launches[0].review, interactive: false, statusState: createStatusState({ startTimeMs: 0 }) };
    completionMessage(reviewer, { name: "review-api", task: "", summary: "Merge verdict: BLOCK", exitCode: 0, elapsed: 1 });
    assert.equal(isFinished(api, "done"), false, "BLOCK never autocloses");
    const next = commit(cwd, "fix.ts");
    setOrderState(api, "wo-3", "accepted", "Goal: fix");
    queueReport(api.sessionFile, report(next, "done", "wo-3"));
    deliverPendingReport(api);
    await until(() => launches.length === 2, "round 2");
    await until(() => !childOpen(api), "wo-3 reported");
    completionMessage({ ...reviewer, review: launches[1].review }, { name: "review-api", task: "", summary: "Merge verdict: OK", exitCode: 0, elapsed: 1 });
    assert.equal(reviewStatus(api), "OK");
    assert.equal(isFinished(api, "done"), true);
  });

  it("a reviewer that ended while the lead was away is lost on restart, not reviewing forever", async () => {
    const { launches } = lead();
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    reviewGate.mode = "always";
    queueReport(api.sessionFile, report(sha));
    deliverPendingReport(api);
    await until(() => launches.length === 1, "the reviewer");
    const { reconcileReviews } = await import("../pi-extension/subagents/review.ts");
    reconcileReviews(registryDir(), new Set(["api"]));
    assert.equal(reviewStatus(api), "review failed", "lost");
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
    const ctx = { hasUI: true, ui: { notify: (text: string) => notes.push(text), setWidget() {}, setStatus() {} }, sessionManager: { getBranch: () => branch, getEntries: () => branch } };
    pi.fire("session_start", {}, ctx);
    const flock = (args: string) => pi.registeredCommands.find((c) => c.name === "flock").handler(args, ctx);
    return { ...pi, entries, notes, ctx, flock };
  }

  it("defaults to ask with flock on, off with flock off; persists /flock review (versioned) and Ctrl+Alt+R cycles off → ask → auto → always", async () => {
    boot([]);
    assert.equal(reviewGate.mode, "ask");
    // RG-1 wrote `auto` for "the reviewer starts": that is always now.
    boot([{ type: "custom", customType: "flock-review", data: { mode: "auto" } }]);
    assert.equal(reviewGate.mode, "always", "RG-1 auto migrates to always");
    boot([{ type: "custom", customType: "flock-review", data: { mode: "auto", v: 2 } }]);
    assert.equal(reviewGate.mode, "auto", "a versioned auto is auto");
    boot([{ type: "custom", customType: "flock-review", data: { mode: "bogus", v: 2 } }]);
    assert.equal(reviewGate.mode, "ask", "an unknown mode is ignored");
    boot([{ type: "custom", customType: "subagents-orchestrate", data: { on: false } }, { type: "custom", customType: "flock-review", data: { mode: "auto" } }], []);
    assert.equal(reviewGate.mode, "off", "off while flock is off");

    const lead = boot([]);
    await lead.flock("review off");
    assert.equal(reviewGate.mode, "off");
    for (const mode of ["ask", "auto", "always", "off"]) {
      await lead.registeredShortcuts.get("ctrl+alt+r").handler(lead.ctx);
      assert.equal(reviewGate.mode, mode);
    }
    assert.deepEqual(lead.entries.map((entry) => [entry.customType, entry.data.review, entry.data.v]), [["flock-settings", "off", 1], ["flock-settings", "ask", 1], ["flock-settings", "auto", 1], ["flock-settings", "always", 1], ["flock-settings", "off", 1]]);
    await lead.flock("review always");
    await lead.flock("off");
    assert.equal(reviewGate.mode, "off");
    await lead.flock("review ask");
    assert.equal(lead.notes.at(-1), "The review gate requires flock mode in the parent pane.");
    await lead.flock("on");
    assert.equal(reviewGate.mode, "always", "the choice comes back with flock mode");
  });

  it("/flock review <child> reviews its last report's commit in any mode and leaves the lead a quiet note", async () => {
    const pi = boot([]);
    const launches: any[] = [];
    reviewGate.launch = async (spec) => { launches.push(spec); return { name: spec.name }; };
    await pi.flock("review off");
    const { cwd, base, sha } = repo();
    const api = child("api", cwd, base);
    runningSubagents.set("api", api);
    // Status partial and a commit already reviewed don't matter here: only a commit is needed.
    api.lastReport = { re: "wo-1", status: "partial", chip: "partial", text: report(sha, "partial").report };
    await pi.flock("review api");
    assert.equal(launches.length, 1);
    assert.match(pi.notes.at(-1)!, new RegExp(`^You started review rv-1 of "api" order 1 @${sha.slice(0, 7)} \\(review-api\\)`));
    const note = pi.sentMessages.at(-1);
    assert.deepEqual([note.message.customType, note.options.triggerTurn], ["flock_review", false]);
    assert.equal(reviewStatus(api), "reviewing rv-1");
  });

  it("dashboard: v cycles the gate (flock on), r reviews the selected live child with a checkout", async () => {
    const view: any = { flockOn: true, autoSpawn: false, children: [] };
    const reported = { name: "api", queued: [], questions: [], reminded: false, glyph: "", identity: "", status: "", report: { chip: "", text: "Status: done" } };
    assert.equal(keyEnabled("review", view, undefined), true);
    assert.equal(keyEnabled("review", { ...view, flockOn: false }, undefined), false);
    assert.equal(keyEnabled("reviewNow", view, { ...reported, cwd: "/r/api" }), true);
    assert.equal(keyEnabled("reviewNow", view, { ...reported, cwd: "/r/api", report: undefined }), true, "the checkout's HEAD will do");
    assert.equal(keyEnabled("reviewNow", view, reported), false, "no checkout");
    assert.equal(keyEnabled("reviewNow", view, { ...reported, cwd: "/r/api", closed: true }), false);
    const calls: string[] = [];
    const host: any = {
      state: () => ({ children: [], flockOn: true, autoSpawn: false, reviewMode: "ask" }),
      setReview: (_ctx: unknown, mode: string) => calls.push(`mode ${mode}`),
      reviewChild: async (_ctx: unknown, name: string) => { calls.push(`review ${name}`); },
    };
    const ctx: any = { ui: { notify: (text: string) => calls.push(text) } };
    await toggleFlock(ctx, host, "review");
    await runFlock("review always", ctx, host);
    await runFlock("review api", ctx, host);
    await runFlock("review", ctx, host);
    // FS-1: no argument cycles the gate, like v.
    assert.deepEqual(calls, ["mode auto", "mode always", "review api", "mode auto"]);
  });
});

describe("the reviewer launch", () => {
  it("launches `reviewer` in the child's checkout with its profile's model, no approval preview, registered and watched", async () => {
    fixture.tmux.restore();
    fixture.tmux = fakeTmux({ pane: null, tmux: "/tmp/fake-review,1,0", script: (LOG_ARGS) => `${LOG_ARGS}\ncase "$1" in split-window) echo "%42";; esac` });
    const restoreDelay = process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
    process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = "0";
    const pi = createMockExtensionApi();
    pi.api.getActiveTools = () => ["subagent"];
    (subagentsModule as any).default(pi.api);
    const sessionDir = join(fixture.root, "lead-sessions");
    mkdirSync(sessionDir, { recursive: true });
    let previews = 0;
    const ctx: any = {
      cwd: fixture.root, hasUI: true, model: { provider: "openai", id: "default", reasoning: true },
      modelRegistry: { find: (provider: string, id: string) => ({ provider, id, reasoning: true }), hasConfiguredAuth: () => true, getError: () => undefined },
      sessionManager: { getSessionFile: () => join(sessionDir, "lead.jsonl"), getSessionDir: () => sessionDir, getSessionId: () => "lead", getBranch: () => [], getEntries: () => [] },
      ui: { notify() {}, setWidget() {}, setStatus() {}, custom: async () => { previews++; } },
    };
    pi.fire("session_start", {}, ctx);
    try {
      const { cwd, sha } = repo();
      registerName(join(sessionDir, "artifacts", "lead"), "review-api", { sessionFile: join(fixture.root, "old.jsonl"), sessionId: null });
      const { name, model } = await reviewGate.launch({ name: "review-api", cwd, task: "Review it", review: { id: "rv-1", child: "api", re: "wo-1", sha } });
      assert.equal(name, "review-api-2", "unique against every registered name");
      assert.equal(model, "openai-codex/gpt-6.2-sol:high", "RN-1: the launch model goes to the review record");
      assert.equal(previews, 0, "the review decision is the approval");
      const reviewer = [...runningSubagents.values()].find((running) => running.name === name)!;
      assert.deepEqual([reviewer.agent, reviewer.persistent, reviewer.cwd, reviewer.review], ["reviewer", false, cwd, { id: "rv-1", child: "api", re: "wo-1", sha }]);
      assert.ok(fixture.tmux.calls().some((line) => line.startsWith(`split-window -d -c ${cwd}`)), fixture.tmux.text());
      const script = execFileSync("cat", [reviewer.launchScriptFile!], { encoding: "utf8" });
      assert.match(script, /--model 'openai-codex\/gpt-6\.2-sol:high'/);
      assert.match(script, /PI_SUBAGENT_AGENT='?reviewer/);
      // Its pane metadata carries the review, so a reloaded lead still tags its result.
      assert.ok(fixture.tmux.calls().some((line) => line.includes('"review":{"id":"rv-1"')), "pane metadata");
      // RG-2: its badge names the review and its child.
      assert.ok(fixture.tmux.calls().some((line) => line.endsWith("@pi-child-label rv-1 ▸ api")), fixture.tmux.text());
      // rv-22 #1: the loadout says whose launch it was, for after it exits: the gate's carries its review, any other null.
      assert.deepEqual(readSubagentLoadout(reviewer.sessionFile)!.review, { id: "rv-1", child: "api" });
      const raw = await launchSubagent({ agent: "reviewer", name: "review-api-3", task: "Look at it", cwd }, ctx);
      assert.equal(readSubagentLoadout(raw.sessionFile)!.review, null);
      // Both exit beside a closed api: the gate's reviewer is no row, the raw one stays (and keeps its reopen).
      const dir = join(sessionDir, "artifacts", "lead");
      const apiFile = join(fixture.root, "api-closed.jsonl");
      writeSubagentLoadout(apiFile, { ...readSubagentLoadout(raw.sessionFile)!, agent: "repo", review: null });
      registerName(dir, "api", { sessionFile: apiFile, sessionId: null });
      registerName(dir, "review-api-3", { sessionFile: raw.sessionFile, sessionId: null });
      for (const file of [apiFile, reviewer.sessionFile, raw.sessionFile]) writeFileSync(file, "");
      const closed = closedChildren(dir, new Set());
      assert.deepEqual(closed.map((item) => item.name).sort(), ["api", "review-api-2", "review-api-3"]);
      assert.deepEqual(dashboardView([], { flockOn: true, autoSpawn: false } as any, new Map(), closed).children.map((item) => item.name), ["api", "review-api-3"]);
      raw.abortController?.abort();
      reviewer.abortController?.abort();
    } finally {
      for (const running of runningSubagents.values()) running.abortController?.abort();
      if (restoreDelay === undefined) delete process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
      else process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = restoreDelay;
    }
  });
});

