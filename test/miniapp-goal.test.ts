// MA-10: the goal from the phone. A `goal {op, check?}` action, checked against the goal as it is, run through `/fl
// goal`'s own handler (runGoal: its notices, its saved entry), read back from the snapshot, audited; the app's controls.
import { createMockExtensionApi } from "./helpers.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { actionOf, actionProblem, type QueuedAction } from "../miniapp/shared/snapshot.ts";
import { runAction, type ActionHost } from "../pi-extension/telegram/miniapp-actions.ts";
import type { RemoteActions } from "../pi-extension/telegram/consumer.ts";
import type { AuditInput } from "../pi-extension/telegram/remote-audit.ts";
import { goalConfirmText, goalControls } from "../miniapp/web/model.ts";
import { retryCheck } from "../miniapp/web/guard.ts";
import { snapshot as fixtureSnapshot } from "./miniapp-fixtures.ts";

const USER = 42;
const action = (body: Record<string, unknown>): QueuedAction => ({ id: "00000000-0000-4000-8000-000000000001", userId: USER, queuedAt: 0, ...body } as QueuedAction);
const GOAL_ENTRY = "pi-orchestrator-goal";

describe("MA-10: the relay checks a goal action's shape", () => {
  it("ops and a check index for accept and reject only", () => {
    for (const op of ["pause", "resume", "complete"]) assert.equal(actionProblem({ id: "abcdefgh-1", kind: "goal", op }), undefined, op);
    for (const op of ["accept", "reject"]) assert.equal(actionProblem({ id: "abcdefgh-1", kind: "goal", op, check: 0 }), undefined, op);
    assert.deepEqual(actionOf({ id: "abcdefgh-1", kind: "goal", op: "accept", check: 3, text: "x" }), { id: "abcdefgh-1", kind: "goal", op: "accept", check: 3 });
    assert.deepEqual(actionOf({ id: "abcdefgh-1", kind: "goal", op: "pause" }), { id: "abcdefgh-1", kind: "goal", op: "pause" });
    assert.match(actionProblem({ id: "abcdefgh-1", kind: "goal", op: "clear" })!, /op must be one of accept, reject, pause, resume, complete/);
    assert.match(actionProblem({ id: "abcdefgh-1", kind: "goal", op: "accept" })!, /check is required/);
    assert.match(actionProblem({ id: "abcdefgh-1", kind: "goal", op: "accept", check: -1 })!, /check is required/);
    assert.match(actionProblem({ id: "abcdefgh-1", kind: "goal", op: "accept", check: 1.5 })!, /check is required/);
    assert.match(actionProblem({ id: "abcdefgh-1", kind: "goal", op: "pause", check: 0 })!, /no check for pause/);
  });
});

describe("MA-10: Pi runs it through /fl goal's own handler, checked against the goal as it is", () => {
  async function lead(goal?: object) {
    const pi = createMockExtensionApi();
    pi.api.getActiveTools = () => ["subagent"];
    const index = await import("../pi-extension/subagents/index.ts");
    index.default(pi.api);
    pi.startSession();
    const branch: any[] = goal ? [{ type: "custom", customType: GOAL_ENTRY, data: goal }] : [];
    const appended: Array<[string, any]> = [];
    pi.api.appendEntry = (type: string, data: any) => void (appended.push([type, data]), branch.push({ type: "custom", customType: type, data }));
    const notes: string[] = [];
    let tuiConfirms = 0;
    const ctx: any = {
      ...pi.lead.ctx, hasUI: true, sessionManager: { ...pi.lead.ctx.sessionManager, getBranch: () => branch },
      ui: { ...pi.lead.ctx.ui, notify: (text: string) => void notes.push(text), confirm: async () => (tuiConfirms++, false), setWidget() {}, setStatus() {} },
    };
    const remote = index.__test__.telegramRemote()!(ctx);
    const goalOf = () => index.__test__.miniAppSnapshot()!(ctx).goal;
    return { pi, remote, goalOf, appended, notes, tuiConfirms: () => tuiConfirms };
  }
  const goal = { objective: "Ship odds v2", criteria: ["tests pass", "docs", "deployed"], accepted: [true, false, false], status: "active", ticket: "ABC-1234" };

  it("accept, reject, pause, resume, complete: done through runGoal (its saved entry, its notice); the snapshot reads it back, ticket and all", async () => {
    const { pi, remote, goalOf, appended, notes, tuiConfirms } = await lead(goal);
    assert.equal(goalOf()!.ticket, "ABC-1234");
    assert.deepEqual(await remote.goalAction!("accept", 1), { status: "done", message: "✓ check 2 accepted" });
    assert.deepEqual(goalOf()!.checks.map((check) => check.accepted), [true, true, false]);
    assert.ok(notes.includes("Check 2 accepted · 2/3 checks"), "runGoal's own notice");
    assert.deepEqual(appended.at(-1)![0], GOAL_ENTRY, "runGoal's own entry");
    assert.deepEqual(await remote.goalAction!("reject", 0), { status: "done", message: "✓ check 1 rejected" });
    assert.deepEqual(goalOf()!.checks.map((check) => check.accepted), [false, true, false]);
    assert.deepEqual(await remote.goalAction!("pause"), { status: "done", message: "✓ goal paused" });
    assert.equal(goalOf()!.status, "paused");
    assert.deepEqual(await remote.goalAction!("resume"), { status: "done", message: "✓ goal resumed" });
    assert.equal(goalOf()!.status, "active");
    // The TUI's own confirm isn't asked: the operator confirmed on the phone (the action is that confirmation).
    assert.deepEqual(await remote.goalAction!("complete"), { status: "done", message: "✓ goal complete" });
    assert.equal(goalOf()!.status, "complete");
    assert.equal(tuiConfirms(), 0);
    pi.fire("session_shutdown", { reason: "reload" });
  });

  it("already and rejected, with reasons; nothing written for them", async () => {
    const { pi, remote, appended } = await lead({ ...goal, status: "paused" });
    assert.deepEqual(await remote.goalAction!("pause"), { status: "already", message: "the goal is already paused" });
    assert.deepEqual(await remote.goalAction!("accept", 0), { status: "already", message: "check 1 is already accepted" });
    assert.deepEqual(await remote.goalAction!("reject", 1), { status: "already", message: "check 2 isn't accepted" });
    assert.deepEqual(await remote.goalAction!("accept", 3), { status: "rejected", message: "check 4 doesn't exist: the goal has 3 checks" });
    assert.equal(appended.filter(([type]) => type === GOAL_ENTRY).length, 0);
    pi.fire("session_shutdown", { reason: "reload" });
    const done = await lead({ ...goal, status: "complete" });
    assert.deepEqual(await done.remote.goalAction!("complete"), { status: "already", message: "the goal is already complete" });
    for (const [op, check] of [["resume"], ["pause"], ["accept", 1]] as const) assert.deepEqual(await done.remote.goalAction!(op, check), { status: "rejected", message: "the goal is complete" }, op);
    done.pi.fire("session_shutdown", { reason: "reload" });
    const none = await lead();
    assert.deepEqual(await none.remote.goalAction!("pause"), { status: "rejected", message: "no goal" });
    none.pi.fire("session_shutdown", { reason: "reload" });
  });

  it("the complete rule mirrors the TUI's: unaccepted checks don't block it (the confirm says how many)", async () => {
    const { pi, remote, goalOf } = await lead({ ...goal, accepted: [false, false, false] });
    assert.equal((await remote.goalAction!("complete")).status, "done");
    assert.equal(goalOf()!.status, "complete");
    pi.fire("session_shutdown", { reason: "reload" });
  });
});

describe("MA-10: runAction audits it (`<op>` or `<op> #<n>`)", () => {
  it("an async result, audited once; a thrown handler is an error", async () => {
    const audits: AuditInput[] = [];
    const remote: RemoteActions = {
      steer: () => {}, order: () => undefined, answer: () => "unknown", stop: () => ({ status: "done", message: "" }),
      status: () => "", children: () => "", goal: () => "", detail: () => undefined, diff: async () => ({ error: "" }),
      audit: (entry) => void audits.push(entry),
      goalAction: async (op, check) => (op === "pause" ? { status: "done", message: "✓ goal paused" } : check === 9 ? Promise.reject(new Error("session gone")) : { status: "done", message: `✓ check ${check! + 1} accepted` }),
    };
    const host: ActionHost = { remote, pairedUserId: () => USER, live: () => true, choices: () => undefined, settled: () => undefined };
    assert.deepEqual(await runAction(action({ kind: "goal", op: "accept", check: 1 }), host), { status: "done", message: "✓ check 2 accepted" });
    assert.deepEqual(await runAction(action({ kind: "goal", op: "pause" }), host), { status: "done", message: "✓ goal paused" });
    assert.deepEqual(await runAction(action({ kind: "goal", op: "accept", check: 9 }), host), { status: "error", message: "session gone" });
    assert.deepEqual(audits.map((entry) => [entry.action, entry.target, entry.result]), [["goal", "accept #2", "done"], ["goal", "pause", "done"], ["goal", "accept #10", "error"]]);
  });
});

describe("MA-10: the app's Goal segment", () => {
  const snap = (over: Record<string, unknown> = {}) => fixtureSnapshot("s1", { goal: { objective: "Ship odds v2", status: "active", ticket: "ABC-1234", checks: [{ text: "tests", accepted: true }, { text: "docs", accepted: false }, { text: "deployed", accepted: false }], ...over } } as any);

  it("controls from the snapshot: each check accept or reject, Pause or Resume, Complete; read-only when it can't act", () => {
    const view = goalControls(snap(), undefined)!;
    assert.deepEqual(view.checks.map((check) => check.op), ["reject", "accept", "accept"]);
    assert.deepEqual([view.pause, view.complete], ["pause", true]);
    assert.equal(goalControls(snap({ status: "paused" }), undefined)!.pause, "resume");
    const done = goalControls(snap({ status: "complete" }), undefined)!;
    assert.deepEqual([done.pause, done.complete, done.checks.every((check) => !check.op)], [undefined, false, true]);
    assert.equal(goalControls(snap(), "Publishing is off: turn it on in the TUI with /fl telegram on")!.blocked, "Publishing is off: turn it on in the TUI with /fl telegram on");
    assert.equal(goalControls(fixtureSnapshot("s1", { goal: undefined }), undefined), undefined);
  });

  it("the complete confirm counts the unaccepted checks and says it closes the goal as you", () => {
    assert.equal(goalConfirmText(snap().goal!, "TG-7 · pi-flock"), "Complete the goal of TG-7 · pi-flock? 2 of 3 checks aren't accepted yet. Only you close a goal: this counts as you.");
    assert.equal(goalConfirmText(snap({ checks: [{ text: "a", accepted: true }] }).goal!, "TG-7"), "Complete the goal of TG-7? Its 1 check is accepted. Only you close a goal: this counts as you.");
    assert.ok(goalConfirmText(snap().goal!, "x".repeat(400)).length <= 256);
  });

  it("Retry of complete asks its confirm again; of an accept, nothing to ask", async () => {
    const asked: string[] = [];
    const confirm = goalConfirmText(snap().goal!, "TG-7");
    assert.equal(await retryCheck({ kind: "goal" }, { said: "complete the goal", guard: { confirm, reason: "Complete the goal" } }, { confirm: async (text) => (asked.push(text), true), guard: async () => { throw new Error("no second factor"); } }), true);
    assert.match(asked[0], /^Try again\? Complete the goal of TG-7\? 2 of 3 checks aren't accepted yet\./);
    assert.equal(await retryCheck({ kind: "goal" }, { said: "accept check 2" }, { confirm: async () => { throw new Error("not asked"); }, guard: async () => { throw new Error("not asked"); } }), true);
  });
});
