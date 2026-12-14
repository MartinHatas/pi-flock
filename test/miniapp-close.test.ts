// MA-5: close a child from the phone. The relay takes `close {child}`; Pi runs it through the TUI's own close
// (dashboard `c`: its pane killed, the close reported, the child marked seen, the worktree kept), refusing a busy child
// and one with a review running; the Feed says it was closed from the Mini App. App side: who can be closed, the
// confirm (an unmerged branch warned), and where its outcome shows.
import { until } from "./helpers.ts";
import { fixture, registryDir } from "./review-fixtures.ts";
import { setup } from "./review-cap-fixtures.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { actionOf, actionProblem, type QueuedAction, type SnapshotChild } from "../miniapp/shared/snapshot.ts";
import { flockEvents, hasUnread, recordEvent } from "../pi-extension/subagents/events.ts";
import { sendFinal } from "../pi-extension/subagents/orders.ts";
import { forgetReviewStores } from "../pi-extension/subagents/review.ts";
import { readNameRegistry } from "../pi-extension/subagents/session.ts";
import { live, runningSubagents } from "../pi-extension/subagents/state.ts";
import { completionMessage } from "../pi-extension/subagents/watch.ts";
import { runAction } from "../pi-extension/telegram/miniapp-actions.ts";
import { closeConfirmText, closeProblem } from "../miniapp/web/model.ts";
import { barKeys } from "../miniapp/web/chips.ts";

const action = (body: Record<string, unknown>) => ({ id: "abcdefgh-1", userId: 42, queuedAt: 0, ...body }) as QueuedAction;

describe("MA-5: close a child from the Mini App", () => {
  it("the relay: `close` needs a child (the order's rules); only its fields are queued", () => {
    assert.equal(actionProblem({ id: "abcdefgh-1", kind: "close", child: "api" }), undefined);
    assert.equal(actionProblem({ id: "abcdefgh-1", kind: "close" }), "child is required");
    assert.equal(actionProblem({ id: "abcdefgh-1", kind: "close", child: "x".repeat(81) }), "child is required");
    assert.deepEqual(actionOf({ id: "abcdefgh-1", kind: "close", child: "api", text: "x" }), { id: "abcdefgh-1", kind: "close", child: "api" });
  });

  /** The fake tmux answers `show-options … @pi-child-phase` with the live phase (a file), and `if-shell` refuses when the pane moved. */
  function liveTmux() {
    const phaseFile = join(fixture.root, "phase");
    const movedFile = join(fixture.root, "moved");
    fixture.tmux.write((log) => `${log}\ncase "$1" in\n  show-options) cat '${phaseFile}' 2>/dev/null ;;\n  if-shell) [ -f '${movedFile}' ] && echo flock-close-refused ;;\nesac\nexit 0`);
    return {
      phase: (value: string) => writeFileSync(phaseFile, value ? `${value}\n` : ""),
      moved: () => writeFileSync(movedFile, ""),
    };
  }
  async function remoteFor(t: ReturnType<typeof setup>) {
    const index = await import("../pi-extension/subagents/index.ts");
    const notes: string[] = [];
    const remote = index.__test__.telegramRemote()!({ isIdle: () => true, abort: () => {}, ui: { notify: (text: string) => notes.push(text) }, sessionManager: t.lead.ctx.sessionManager, cwd: t.cwd } as any);
    return { notes, host: { remote, pairedUserId: () => 42, live: () => true, choices: () => undefined, settled: () => undefined } };
  }

  it("Pi: a busy child and one with a review running are refused; a ready one closes the TUI's way: pane gone, closed from the Mini App, seen", async () => {
    const t = setup("off" as any);
    const tmux = liveTmux();
    const { notes, host } = await remoteFor(t);
    const api = t.api;
    for (const busy of ["question", "approval"]) {
      live.childPhases.set(api.surface, busy);
      tmux.phase(busy);
      assert.deepEqual(runAction(action({ kind: "close", child: "api" }), host), { status: "rejected", message: "busy: ask the lead or stop it first" }, busy);
    }
    live.childPhases.set(api.surface, "done");
    tmux.phase("done");
    forgetReviewStores();
    writeFileSync(join(registryDir(), "reviews.json"), JSON.stringify({ seq: 1, decisions: {}, reviews: { "rv-1": { id: "rv-1", child: "api", state: "running", sha: "abc1234", at: Date.now() } } }));
    assert.deepEqual(runAction(action({ kind: "close", child: "api" }), host), { status: "rejected", message: "a review is running" });
    forgetReviewStores();
    writeFileSync(join(registryDir(), "reviews.json"), JSON.stringify({ seq: 0, decisions: {}, reviews: {} }));
    assert.deepEqual(runAction(action({ kind: "close", child: "ghost" }), host), { status: "rejected", message: "ghost isn't running: nothing to close." });
    // Ready: closed through dashboard `c`'s path (its pane killed, only while its phase is still the one checked).
    await new Promise((resolve) => setTimeout(resolve, 2));
    recordEvent({ kind: "report", level: "info", child: "api", text: "api ✓ reported done" });
    assert.equal(hasUnread("api"), true);
    assert.deepEqual(runAction(action({ kind: "close", child: "api" }), host), { status: "done", message: "✓ closing api" });
    const kill = fixture.tmux.calls().find((call) => call.startsWith("if-shell"));
    assert.equal(kill, `if-shell -F -t ${api.surface} #{==:#{@pi-child-phase},done} kill-pane -t ${api.surface} display-message -p flock-close-refused`);
    assert.ok(notes.some((note) => /from the Mini App → api: closing/.test(note)));
    // The pane gone, the watcher reports it (here by hand, as the watcher would).
    runningSubagents.delete("api");
    // Ready: its orders reported (else the close lists open work, as in the TUI).
    api.orders.clear();
    sendFinal(api.sessionFile, completionMessage(api, { name: "api", task: "", summary: "", exitCode: 0, elapsed: 3 } as any));
    await until(() => flockEvents().some((event) => event.kind === "close" && event.child === "api"), "the close event");
    assert.equal(flockEvents().findLast((event) => event.kind === "close")!.text, "api ○ closed from the Mini App");
    assert.equal(hasUnread("api"), false, "seen (UC-1)");
    // Closed in the registry's terms: registered, not running (dashboard `c`'s Closed list reads exactly this).
    assert.ok(readNameRegistry(registryDir()).api && !runningSubagents.has("api"), "closed in the registry");
  });

  it("rv-49 1: the live phase decides, not the cached one: busy since the tick → refused; unknown → refused; moved at the kill → refused; stalled → closed", async () => {
    const t = setup("off" as any);
    const tmux = liveTmux();
    const { host } = await remoteFor(t);
    const api = t.api;
    // The slow tick saw it done; it asked a question since.
    live.childPhases.set(api.surface, "done");
    tmux.phase("question");
    assert.deepEqual(runAction(action({ kind: "close", child: "api" }), host), { status: "rejected", message: "busy: ask the lead or stop it first" });
    // Done on its pane, but a question of its own still open in the lead's record: busy.
    tmux.phase("done");
    api.questions = new Map([["q-1", { id: "q-1" } as any]]);
    assert.deepEqual(runAction(action({ kind: "close", child: "api" }), host), { status: "rejected", message: "busy: ask the lead or stop it first" });
    api.questions = new Map();
    // In a turn, with activity: busy (only a stalled turn closes).
    tmux.phase("working");
    assert.deepEqual(runAction(action({ kind: "close", child: "api" }), host), { status: "rejected", message: "busy: ask the lead or stop it first" });
    tmux.phase("");
    assert.deepEqual(runAction(action({ kind: "close", child: "api" }), host), { status: "rejected", message: "can't tell what api is doing now: try again" });
    // Checked done, then it moved before the kill: tmux's own check (if-shell) refuses it.
    tmux.phase("done");
    tmux.moved();
    assert.deepEqual(runAction(action({ kind: "close", child: "api" }), host), { status: "rejected", message: "api changed just now: try again" });
    assert.equal(api.closedFrom, undefined, "not marked as closed from the app");
  });

  it("rv-49, the lead's call: a stalled child (in a turn, no activity) closes, killed only while still `working`", async () => {
    const t = setup("off" as any);
    const tmux = liveTmux();
    const { host } = await remoteFor(t);
    tmux.phase("working");
    live.childPhases.set(t.api.surface, "working");
    // No activity it can read for two minutes: stalled (status.ts), still after its file is read again at the close.
    t.api.statusState = { ...t.api.statusState, firstObservationAtMs: Date.now() - 120_000 };
    assert.deepEqual(runAction(action({ kind: "close", child: "api" }), host), { status: "done", message: "✓ closing api" });
    assert.ok(fixture.tmux.calls().some((call) => call.startsWith(`if-shell -F -t ${t.api.surface} #{==:#{@pi-child-phase},working}`)), fixture.tmux.calls().join("\n"));
  });

  it("rv-49 4: the snapshot carries a worktree child's merge whatever its state (reported, failed, interrupted)", async () => {
    const t = setup("off" as any);
    const index = await import("../pi-extension/subagents/index.ts");
    const child = () => index.__test__.miniAppSnapshot()!(t.lead.ctx as any).children.find((row: SnapshotChild) => row.name === "api")!;
    t.api.sourceCwd = join(fixture.root, "source");
    t.api.merged = false;
    for (const phase of ["reported", "failed", "interrupted"]) {
      live.childPhases.set(t.api.surface, phase);
      assert.deepEqual([child().state, child().merged], [phase, false], phase);
    }
    t.api.merged = true;
    assert.equal(child().merged, true);
    // Outside a flock worktree: nothing to merge, nothing said.
    t.api.sourceCwd = t.api.cwd;
    delete t.api.merged;
    assert.equal(child().merged, undefined);
  });

  it("rv-49 6: a close with open work keeps where it came from on its Feed line", async () => {
    const t = setup("off" as any);
    const api = t.api;
    api.closedFrom = "the Mini App";
    runningSubagents.delete("api");
    sendFinal(api.sessionFile, completionMessage(api, { name: "api", task: "", summary: "", exitCode: 0, elapsed: 3 } as any));
    await until(() => flockEvents().some((event) => event.kind === "undelivered" && event.child === "api"), "the undelivered event");
    assert.match(flockEvents().findLast((event) => event.kind === "undelivered")!.text, /^api ⚠ closed from the Mini App with open work: 1 unreported order\(s\)$/);
  });

  const row = (over: Partial<SnapshotChild> = {}): SnapshotChild => ({ name: "api", profile: "repo", state: "ready", label: "ready to close", elapsedSec: 1, questions: [], reviews: [], canOrder: true, branch: "feat/TG-7", ...over });

  it("app: who can be closed, and why not", () => {
    for (const state of ["ready", "unmerged", "reported", "leadReading", "nextQueued", "parked", "reportedLocal", "idle", "waiting", "failed", "interrupted", "stalled"] as const) assert.equal(closeProblem(row({ state })), undefined, state);
    for (const state of ["starting", "active", "working", "asking", "approval"] as const) assert.equal(closeProblem(row({ state })), "busy: ask the lead or stop it first", state);
    assert.equal(closeProblem(row({ reviews: [{ id: "rv-1", verdict: "running", p0: 0, p1: 0, model: "x" }] })), "a review is running");
    assert.equal(closeProblem(row({ canOrder: false })), "a gate reviewer closes with its review");
  });

  it("app: the confirm says what goes and what stays, and warns of an unmerged branch", () => {
    assert.equal(closeConfirmText(row()), "Close api? Its pane and session close; the worktree stays.");
    assert.equal(closeConfirmText(row({ state: "unmerged" })), "Close api? Its pane and session close; the worktree stays.\n\n⚠️ feat/TG-7 is not merged");
    assert.equal(closeConfirmText(row({ state: "unmerged", branch: undefined })), "Close api? Its pane and session close; the worktree stays.\n\n⚠️ its branch is not merged");
    assert.ok(closeConfirmText(row({ name: "n".repeat(80), state: "unmerged", branch: "b".repeat(120) })).length <= 256);
    // rv-49 4: the merge is its own fact: a reported, failed or interrupted child whose branch isn't merged warns too.
    for (const state of ["reported", "failed", "interrupted"] as const) assert.match(closeConfirmText(row({ state, merged: false })), /⚠️ feat\/TG-7 is not merged$/, state);
    assert.equal(closeConfirmText(row({ state: "reported", merged: true })), "Close api? Its pane and session close; the worktree stays.");
    // The lead's decision: a stalled child closes, with a warning.
    assert.equal(closeConfirmText(row({ state: "stalled" })), "Close api? Its pane and session close; the worktree stays.\n\n⚠️ api is stalled: closing ends its current turn.");
    assert.ok(closeConfirmText(row({ name: "n".repeat(80), state: "stalled", merged: false, branch: "b".repeat(120) })).length <= 256);
  });

  it("app: the outcome shows where it was tapped: the child's bar tracks its close", () => {
    assert.deepEqual(barKeys("s1", { kind: "order", child: "api" }), ["s1:order:api", "s1:steer:api", "s1:close:api", "s1:stop"]);
  });
});
