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
    const rev = "0123456789ab";
    for (const op of ["pause", "resume", "complete"]) assert.equal(actionProblem({ id: "abcdefgh-1", kind: "goal", op, rev }), undefined, op);
    for (const op of ["accept", "reject"]) assert.equal(actionProblem({ id: "abcdefgh-1", kind: "goal", op, check: 0, rev, checkText: "tests" }), undefined, op);
    assert.deepEqual(actionOf({ id: "abcdefgh-1", kind: "goal", op: "accept", check: 3, rev, checkText: "tests", text: "x" }), { id: "abcdefgh-1", kind: "goal", op: "accept", check: 3, rev, checkText: "tests" });
    assert.deepEqual(actionOf({ id: "abcdefgh-1", kind: "goal", op: "pause", rev }), { id: "abcdefgh-1", kind: "goal", op: "pause", rev });
    assert.match(actionProblem({ id: "abcdefgh-1", kind: "goal", op: "clear", rev })!, /op must be one of accept, reject, pause, resume, complete/);
    assert.match(actionProblem({ id: "abcdefgh-1", kind: "goal", op: "accept", rev, checkText: "t" })!, /check is required/);
    assert.match(actionProblem({ id: "abcdefgh-1", kind: "goal", op: "accept", check: -1, rev, checkText: "t" })!, /check is required/);
    assert.match(actionProblem({ id: "abcdefgh-1", kind: "goal", op: "accept", check: 1.5, rev, checkText: "t" })!, /check is required/);
    assert.match(actionProblem({ id: "abcdefgh-1", kind: "goal", op: "pause", check: 0, rev })!, /no check for pause/);
    // rv-55: the revision it was seen at, always; the check's text for accept and reject.
    assert.match(actionProblem({ id: "abcdefgh-1", kind: "goal", op: "complete" })!, /rev is required/);
    assert.match(actionProblem({ id: "abcdefgh-1", kind: "goal", op: "accept", check: 0, rev })!, /checkText is required/);
    assert.match(actionProblem({ id: "abcdefgh-1", kind: "goal", op: "accept", check: 0, rev, checkText: "x".repeat(81) })!, /checkText is required/);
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
    /** As the app asks: the revision and the check's text it saw (`seen`: an older snapshot's goal). */
    const ask = (op: string, check?: number, seen = goalOf()) => remote.goalAction!({ op: op as any, rev: seen?.rev ?? "000000000000", ...(check !== undefined ? { check, checkText: (seen?.checks[check]?.text ?? "x").slice(0, 80) } : {}) });
    return { pi, remote, goalOf, ask, appended, branch, notes, tuiConfirms: () => tuiConfirms };
  }
  const goal = { objective: "Ship odds v2", criteria: ["tests pass", "docs", "deployed"], accepted: [true, false, false], status: "active", ticket: "ABC-1234" };

  it("accept, reject, pause, resume, complete: done through runGoal (its saved entry, its notice); the snapshot reads it back, ticket and all", async () => {
    const { pi, ask, goalOf, appended, notes, tuiConfirms } = await lead(goal);
    assert.equal(goalOf()!.ticket, "ABC-1234");
    assert.deepEqual(await ask("accept", 1), { status: "done", message: "✓ check 2 accepted" });
    assert.deepEqual(goalOf()!.checks.map((check) => check.accepted), [true, true, false]);
    assert.ok(notes.includes("Check 2 accepted · 2/3 checks"), "runGoal's own notice");
    assert.deepEqual(appended.at(-1)![0], GOAL_ENTRY, "runGoal's own entry");
    assert.deepEqual(await ask("reject", 0), { status: "done", message: "✓ check 1 rejected" });
    assert.deepEqual(goalOf()!.checks.map((check) => check.accepted), [false, true, false]);
    assert.deepEqual(await ask("pause"), { status: "done", message: "✓ goal paused" });
    assert.equal(goalOf()!.status, "paused");
    assert.deepEqual(await ask("resume"), { status: "done", message: "✓ goal resumed" });
    assert.equal(goalOf()!.status, "active");
    // The TUI's own confirm isn't asked: the operator confirmed on the phone (the action is that confirmation).
    assert.deepEqual(await ask("complete"), { status: "done", message: "✓ goal complete" });
    assert.equal(goalOf()!.status, "complete");
    assert.equal(tuiConfirms(), 0);
    pi.fire("session_shutdown", { reason: "reload" });
  });

  it("already and rejected, with reasons; nothing written for them", async () => {
    const { pi, ask, appended } = await lead({ ...goal, status: "paused" });
    assert.deepEqual(await ask("pause"), { status: "already", message: "the goal is already paused" });
    assert.deepEqual(await ask("accept", 0), { status: "already", message: "check 1 is already accepted" });
    assert.deepEqual(await ask("reject", 1), { status: "already", message: "check 2 isn't accepted" });
    assert.deepEqual(await ask("accept", 3), { status: "rejected", message: "check 4 doesn't exist: the goal has 3 checks" });
    assert.equal(appended.filter(([type]) => type === GOAL_ENTRY).length, 0);
    pi.fire("session_shutdown", { reason: "reload" });
    const done = await lead({ ...goal, status: "complete" });
    assert.deepEqual(await done.ask("complete"), { status: "already", message: "the goal is already complete" });
    for (const [op, check] of [["resume"], ["pause"], ["accept", 1]] as const) assert.deepEqual(await done.ask(op, check), { status: "rejected", message: "the goal is complete" }, op);
    done.pi.fire("session_shutdown", { reason: "reload" });
    const none = await lead();
    assert.deepEqual(await none.ask("pause"), { status: "rejected", message: "no goal" });
    none.pi.fire("session_shutdown", { reason: "reload" });
  });

  it("the complete rule mirrors the TUI's: unaccepted checks don't block it (the confirm says how many)", async () => {
    const { pi, ask, goalOf } = await lead({ ...goal, accepted: [false, false, false] });
    assert.equal((await ask("complete")).status, "done");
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
      goalAction: async ({ op, check }) => (op === "pause" ? { status: "done", message: "✓ goal paused" } : check === 9 ? Promise.reject(new Error("session gone")) : { status: "done", message: `✓ check ${check! + 1} accepted` }),
    };
    const host: ActionHost = { remote, pairedUserId: () => USER, live: () => true, choices: () => undefined, settled: () => undefined };
    const rev = "0123456789ab";
    assert.deepEqual(await runAction(action({ kind: "goal", op: "accept", check: 1, rev, checkText: "docs" }), host), { status: "done", message: "✓ check 2 accepted" });
    assert.deepEqual(await runAction(action({ kind: "goal", op: "pause", rev }), host), { status: "done", message: "✓ goal paused" });
    assert.deepEqual(await runAction(action({ kind: "goal", op: "accept", check: 9, rev, checkText: "x" }), host), { status: "error", message: "session gone" });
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
    // rv-55: complete is risky: Retry passes the guard (biometrics, or a confirm and a hold) with its first confirm.
    assert.equal(await retryCheck({ kind: "goal", op: "complete" }, { said: "complete the goal", guard: { confirm, reason: "Complete the goal" } }, { confirm: async () => { throw new Error("the guard, not a bare confirm"); }, guard: async (kind, text) => (asked.push(`${kind}: ${text}`), true) }), true);
    assert.match(asked[0], /^goal-complete: Try again\? Complete the goal of TG-7\? 2 of 3 checks aren't accepted yet\./);
    assert.equal(await retryCheck({ kind: "goal", op: "accept" }, { said: "accept check 2" }, { confirm: async () => { throw new Error("not asked"); }, guard: async () => { throw new Error("not asked"); } }), true);
  });
});

describe("rv-55: a goal action is bound to what the operator saw; complete is risky and fresh; Retry stays read-only", () => {
  async function lead(goal: object) {
    const pi = createMockExtensionApi();
    pi.api.getActiveTools = () => ["subagent"];
    const index = await import("../pi-extension/subagents/index.ts");
    index.default(pi.api);
    pi.startSession();
    const branch: any[] = [{ type: "custom", customType: GOAL_ENTRY, data: goal }];
    pi.api.appendEntry = (type: string, data: any) => void branch.push({ type: "custom", customType: type, data });
    const ctx: any = { ...pi.lead.ctx, hasUI: true, sessionManager: { ...pi.lead.ctx.sessionManager, getBranch: () => branch }, ui: { ...pi.lead.ctx.ui, notify() {}, confirm: async () => false, setWidget() {}, setStatus() {} } };
    return { pi, remote: index.__test__.telegramRemote()!(ctx), goalOf: () => index.__test__.miniAppSnapshot()!(ctx).goal!, branch };
  }
  const goal = { objective: "Ship odds v2", criteria: ["tests pass", "docs", "deployed"], accepted: [true, false, false], status: "active" };
  const CHANGED = { status: "rejected", message: "the goal changed since you looked: reopen it" };

  it("1: a replaced goal or an edited check: a stale accept or complete is refused, its Retry too; nothing written", async () => {
    const { pi, remote, goalOf, branch } = await lead(goal);
    const seen = goalOf();
    assert.match(seen.rev!, /^[0-9a-f]{12}$/);
    const accept = { op: "accept" as const, check: 1, rev: seen.rev!, checkText: seen.checks[1].text };
    const complete = { op: "complete" as const, rev: seen.rev! };
    // The goal is replaced in the TUI (another objective, other checks).
    branch.push({ type: "custom", customType: GOAL_ENTRY, data: { objective: "Ship odds v3", criteria: ["a", "b", "c"], accepted: [false, false, false], status: "active" } });
    assert.notEqual(goalOf().rev, seen.rev);
    const before = branch.length;
    assert.deepEqual(await remote.goalAction!(accept), CHANGED);
    assert.deepEqual(await remote.goalAction!(complete), CHANGED);
    assert.deepEqual(await remote.goalAction!(complete), CHANGED, "a Retry keeps its first revision: refused again");
    assert.equal(branch.length, before);
    // A check edited (same objective, its text changed): the revision moves too.
    branch.push({ type: "custom", customType: GOAL_ENTRY, data: { ...goal, criteria: ["tests pass", "docs and screenshots", "deployed"] } });
    assert.deepEqual(await remote.goalAction!({ ...accept, rev: goalOf().rev! }), CHANGED, "the check's text at that index differs");
    assert.deepEqual(await remote.goalAction!({ ...accept, rev: goalOf().rev!, checkText: goalOf().checks[1].text }), { status: "done", message: "✓ check 2 accepted" });
    pi.fire("session_shutdown", { reason: "reload" });
  });

  it("2: the relay takes `goal complete` only from a sign-in at most 10 min old (401 sign in again); other goal ops keep the hour", async () => {
    const { createHash } = await import("node:crypto");
    const { createRelay } = await import("../miniapp/relay/server.ts");
    const { BOT_ID, initData, publicKey, T0 } = await import("./miniapp-fixtures.ts");
    const SECRET = "s3cr3t-relay-token";
    const relay = createRelay({ secretSha256: createHash("sha256").update(SECRET).digest("hex"), botId: BOT_ID, allowedUserId: USER, publicKey, now: () => T0, log: () => {}, sweepMs: 60_000 });
    await new Promise<void>((resolve) => relay.server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(relay.server.address() as import("node:net").AddressInfo).port}`;
    try {
      await fetch(`${base}/api/v1/pi/sessions/lead-1`, { method: "PUT", headers: { authorization: `Bearer ${SECRET}` }, body: JSON.stringify(fixtureSnapshot("lead-1")) });
      let n = 0;
      const act = (body: object, ageSec: number) => fetch(`${base}/api/v1/app/sessions/lead-1/actions`, { method: "POST", headers: { "x-telegram-init-data": initData({ authDate: Math.floor(T0 / 1000) - ageSec }), "content-type": "application/json" }, body: JSON.stringify({ id: `00000000-0000-4000-8000-00000000000${++n}`, kind: "goal", rev: "0123456789ab", ...body }) });
      const stale = await act({ op: "complete" }, 11 * 60);
      assert.equal(stale.status, 401);
      assert.deepEqual(await stale.json(), { error: "sign in again" });
      assert.equal((await act({ op: "complete" }, 9 * 60)).status, 202);
      assert.equal((await act({ op: "pause" }, 30 * 60)).status, 202, "a pause keeps the hour");
      // The app says what to do.
      const { ActionClient, SIGN_IN_AGAIN } = await import("../miniapp/web/actions.ts");
      const client = new ActionClient({ base, fetch, headers: () => ({ "x-telegram-init-data": initData({ authDate: Math.floor(T0 / 1000) - 11 * 60 }) }), uuid: () => "00000000-0000-4000-8000-0000000000aa", onChange: () => {} });
      await client.send("k", "lead-1", { kind: "goal", op: "complete", rev: "0123456789ab" }, "complete the goal");
      assert.deepEqual([client.tracked.get("k")!.status, client.tracked.get("k")!.message], ["failed", SIGN_IN_AGAIN]);
    } finally {
      await relay.close();
    }
  });

  it("2: complete is a risky kind: biometrics, or a confirm and a hold", async () => {
    const { guardKind, secondFactor, RISKY, HOLD_KINDS } = await import("../miniapp/web/guard.ts");
    assert.equal(guardKind({ kind: "goal", op: "complete" }), "goal-complete");
    assert.equal(guardKind({ kind: "goal", op: "accept" }), "goal");
    assert.ok(RISKY.has("goal-complete") && HOLD_KINDS.has("goal-complete"));
    const asked: string[] = [];
    assert.equal(await secondFactor("goal-complete", { confirm: "Complete?", reason: "Complete the goal" }, { bioApprovals: false, confirm: async (text) => (asked.push(`confirm ${text}`), true), hold: async (text) => (asked.push(`hold ${text}`), true) }), "hold");
    assert.deepEqual(asked, ["confirm Complete?", "hold Complete the goal"]);
  });

  it("1: the app sends the revision and the check's text it shows", async () => {
    const { goalBody } = await import("../miniapp/web/model.ts");
    const shown = { objective: "Ship", status: "active" as const, rev: "0123456789ab", checks: [{ text: "x".repeat(120), accepted: false }] };
    assert.deepEqual(goalBody(shown, "accept", 0), { kind: "goal", op: "accept", rev: "0123456789ab", check: 0, checkText: "x".repeat(80) });
    assert.deepEqual(goalBody(shown, "complete"), { kind: "goal", op: "complete", rev: "0123456789ab" });
  });

  it("3: Retry is refused while the session is read-only, before and after its confirmation", async () => {
    let blocked: string | undefined = "Publishing is off: turn it on in the TUI with /fl telegram on";
    const asked: string[] = [];
    const deps = { confirm: async (text: string) => (asked.push(text), true), guard: async (_kind: string, text: string) => (asked.push(text), true), blocked: () => blocked };
    assert.equal(await retryCheck({ kind: "goal", op: "complete" }, { said: "complete", guard: { confirm: "Complete?", reason: "r" } }, deps), false);
    assert.deepEqual(asked, [], "nothing asked while read-only");
    // Read-only by the time the confirmation is given: nothing goes.
    blocked = undefined;
    const late = { ...deps, guard: async (_kind: string, text: string) => (asked.push(text), (blocked = "Pi is offline: actions are off until the session is back."), true) };
    assert.equal(await retryCheck({ kind: "goal", op: "complete" }, { said: "complete", guard: { confirm: "Complete?", reason: "r" } }, late), false);
    assert.equal(asked.length, 1);
    blocked = undefined;
    assert.equal(await retryCheck({ kind: "goal", op: "accept" }, { said: "accept" }, deps), true);
  });
});
