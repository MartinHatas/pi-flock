// MA-13: unread synced with the TUI. The snapshot's `children[].unread` (the TUI's flag) and the list's `unread`; a
// `seen` action ({child} or {all: true}) through the TUI's own marking (DX-3's markSeen, HL-1's `M`), audited; the app
// marks a child seen after 1.5 s on its screen (never on a swipe past) and shows the TUI's dots.
import { createMockExtensionApi } from "./helpers.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { actionOf, actionProblem, type QueuedAction } from "../miniapp/shared/snapshot.ts";
import { createRelay } from "../miniapp/relay/server.ts";
import { buildSnapshot } from "../pi-extension/subagents/miniapp-snapshot.ts";
import { hasUnread, recordEvent, unreadChildren, SEEN_ENTRY } from "../pi-extension/subagents/events.ts";
import { runAction, type ActionHost } from "../pi-extension/telegram/miniapp-actions.ts";
import type { RemoteActions } from "../pi-extension/telegram/consumer.ts";
import type { AuditInput } from "../pi-extension/telegram/remote-audit.ts";
import { childRow, sessionCards, sessionView } from "../miniapp/web/model.ts";
import { SeenDwell, SEEN_DWELL_MS } from "../miniapp/web/seen.ts";
import { at, flock, NOW, PHASES } from "./quack-fixtures.ts";
import { BOT_ID, publicKey, snapshot as fixtureSnapshot, T0, USER } from "./miniapp-fixtures.ts";

const ID = "abcdefgh-1";
const action = (body: Record<string, unknown>): QueuedAction => ({ id: "00000000-0000-4000-8000-000000000001", userId: USER, queuedAt: 0, ...body } as QueuedAction);

describe("MA-13: the relay checks a seen action's shape", () => {
  it("{child} or {all: true}, exactly one; only its fields go on", () => {
    assert.equal(actionProblem({ id: ID, kind: "seen", child: "api" }), undefined);
    assert.equal(actionProblem({ id: ID, kind: "seen", all: true }), undefined);
    assert.deepEqual(actionOf({ id: ID, kind: "seen", child: "api", extra: 1 }), { id: ID, kind: "seen", child: "api" });
    assert.deepEqual(actionOf({ id: ID, kind: "seen", all: true }), { id: ID, kind: "seen", all: true });
    for (const body of [{}, { child: "api", all: true }, { child: "" }, { child: "x".repeat(81) }, { child: 3 }, { all: false }, { all: "yes" }]) {
      assert.match(actionProblem({ id: ID, kind: "seen", ...body }) ?? "", /seen takes child or all: true/, JSON.stringify(body));
    }
  });

  it("the session list carries the TUI's unread total", async () => {
    const SECRET = "s3cr3t-relay-token";
    const relay = createRelay({ secretSha256: createHash("sha256").update(SECRET).digest("hex"), botId: BOT_ID, allowedUserId: USER, publicKey, now: () => T0, log: () => {}, sweepMs: 60_000 });
    await new Promise<void>((resolve) => relay.server.listen(0, "127.0.0.1", resolve));
    try {
      const base = `http://127.0.0.1:${(relay.server.address() as AddressInfo).port}`;
      const put = await fetch(`${base}/api/v1/pi/sessions/lead-1`, { method: "PUT", headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" }, body: JSON.stringify(fixtureSnapshot("lead-1", { unread: 3 })) });
      assert.equal(put.status, 204);
      const { initData } = await import("./miniapp-fixtures.ts");
      const list = await (await fetch(`${base}/api/v1/app/sessions`, { headers: { "x-telegram-init-data": initData({ authDate: Math.floor(T0 / 1000) - 60 }) } })).json();
      assert.equal(list[0].unread, 3);
    } finally {
      await relay.close();
    }
  });
});

describe("MA-13: the snapshot says which children the TUI has unread", () => {
  it("children[].unread: true for those in the TUI's unread list, absent otherwise", () => {
    const agents = flock();
    const built = at(() => buildSnapshot({ sessionId: "lead-1", title: "t", cwd: "/r", now: NOW, panel: { flockOn: true, autoSpawn: false }, agents, phases: PHASES, events: [], unread: 1, unreadAt: { [agents[1].name]: NOW - 1_000 }, waiting: [] }));
    assert.equal(built.children.find((child) => child.name === agents[1].name)!.unread, true);
    assert.ok(built.children.filter((child) => child.name !== agents[1].name).every((child) => child.unread === undefined));
    assert.equal(built.unread, 1);
  });
});

describe("MA-13: Pi marks seen the TUI's way", () => {
  async function lead() {
    const pi = createMockExtensionApi();
    let active = ["subagent"];
    pi.api.getActiveTools = () => active;
    pi.api.setActiveTools = (tools: string[]) => { active = tools; };
    const entries: Array<[string, any]> = [];
    pi.api.appendEntry = (type: string, data: any) => void entries.push([type, data]);
    const index = await import("../pi-extension/subagents/index.ts");
    index.default(pi.api);
    pi.startSession();
    const notes: string[] = [];
    const ctx: any = { ...pi.lead.ctx, hasUI: true, ui: { ...pi.lead.ctx.ui, notify: (text: string) => void notes.push(text), confirm: async () => true, setWidget() {}, setStatus() {} } };
    const remote = index.__test__.telegramRemote()!(ctx);
    const snap = () => index.__test__.miniAppSnapshot()!(ctx);
    return { pi, remote, snap, entries, notes };
  }

  it("{child}: the dashboard's mark (a flock_seen entry), the TUI's unread drops, the snapshot follows; already when nothing is unread", async () => {
    const { pi, remote, snap, entries } = await lead();
    const ts = Date.now() - 1_000;
    recordEvent({ kind: "report", level: "info", child: "api", text: "api reported", ts });
    recordEvent({ kind: "report", level: "info", child: "web", text: "web reported", ts });
    assert.deepEqual(unreadChildren().sort(), ["api", "web"]);
    assert.equal(snap().unread, 2);
    assert.deepEqual(remote.seen!({ child: "api" }), { status: "done", message: "✓ api seen" });
    assert.equal(hasUnread("api"), false);
    assert.deepEqual(unreadChildren(), ["web"], "the dashboard's • N unread drops");
    assert.equal(snap().unread, 1);
    const mark = entries.filter(([type]) => type === SEEN_ENTRY).at(-1)![1];
    assert.equal(mark.child, "api");
    assert.equal(mark.v, 1);
    assert.ok(mark.ts >= ts, "seen up to now, as the dashboard's (and UC-1's) mark");
    assert.deepEqual(remote.seen!({ child: "api" }), { status: "already", message: "api has nothing unread" });
    assert.deepEqual(remote.seen!({ child: "nobody" }), { status: "rejected", message: "unknown child: nobody" });
    pi.fire("session_shutdown", { reason: "reload" });
  });

  it("{all: true} is `M`: every child seen; already when nothing is", async () => {
    const { pi, remote, snap } = await lead();
    recordEvent({ kind: "report", level: "info", child: "api", text: "api reported", ts: Date.now() - 500 });
    recordEvent({ kind: "close", level: "info", child: "db", text: "db closed", ts: Date.now() - 500 });
    const before = unreadChildren().length;
    assert.ok(before >= 1);
    assert.deepEqual(remote.seen!({ all: true }), { status: "done", message: `✓ ${before} marked seen` });
    assert.deepEqual(unreadChildren(), []);
    assert.equal(snap().unread, 0);
    assert.deepEqual(remote.seen!({ all: true }), { status: "already", message: "nothing unread" });
    pi.fire("session_shutdown", { reason: "reload" });
  });

  it("runAction: audited as `seen` with the child or `all`", async () => {
    const audits: AuditInput[] = [];
    const calls: unknown[] = [];
    const remote: RemoteActions = {
      steer: () => {}, order: () => undefined, answer: () => "unknown", stop: () => ({ status: "done", message: "" }),
      status: () => "", children: () => "", goal: () => "", detail: () => undefined, diff: async () => ({ error: "" }),
      audit: (entry) => void audits.push(entry),
      seen: (target) => (calls.push(target), { status: "done", message: "✓" }),
    };
    const host: ActionHost = { remote, pairedUserId: () => USER, live: () => true, choices: () => undefined, settled: () => undefined };
    assert.equal((await runAction(action({ kind: "seen", child: "api" }), host)).status, "done");
    assert.equal((await runAction(action({ kind: "seen", all: true }), host)).status, "done");
    assert.deepEqual(audits.map((entry) => [entry.action, entry.target, entry.result]), [["seen", "api", "done"], ["seen", "all", "done"]]);
    assert.deepEqual(calls, [{ child: "api" }, { all: true }]);
  });
});

describe("MA-13: the app", () => {
  function dwell() {
    let now = 0;
    const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
    const sent: string[] = [];
    const seen = new SeenDwell({
      send: (sessionId, child) => void sent.push(`${sessionId}/${child}`),
      setTimer: (fn, ms) => { const timer = { at: now + ms, fn, live: true }; timers.push(timer); return timer; },
      clearTimer: (timer) => { (timer as { live: boolean }).live = false; },
    });
    const advance = (ms: number) => {
      now += ms;
      for (const timer of timers) if (timer.live && timer.at <= now) { timer.live = false; timer.fn(); }
    };
    return { seen, sent, advance };
  }
  const api = { sessionId: "s1", child: "api" };

  it("no seen before 1.5 s; one after; none on a swipe past; none when nothing is unread", () => {
    assert.equal(SEEN_DWELL_MS, 1500);
    const { seen, sent, advance } = dwell();
    seen.show(api, 100);
    advance(1_499);
    assert.deepEqual(sent, []);
    seen.show(api, 100); // a redraw meanwhile: the same visit
    advance(1);
    assert.deepEqual(sent, ["s1/api"]);
    seen.show(api, 100);
    advance(5_000);
    assert.deepEqual(sent, ["s1/api"], "once per visit");
    // A swipe past: another child for 1 s, then away.
    seen.show({ sessionId: "s1", child: "web" }, 100);
    advance(1_000);
    seen.show(undefined, undefined);
    advance(5_000);
    assert.deepEqual(sent, ["s1/api"]);
    // Nothing unread: nothing sent.
    seen.show({ sessionId: "s1", child: "db" }, undefined);
    advance(5_000);
    assert.deepEqual(sent, ["s1/api"]);
  });

  it("new unread while it is open: seen again after another 1.5 s; hidden (undefined) stops the count", () => {
    const { seen, sent, advance } = dwell();
    seen.show(api, 100);
    advance(1_500);
    seen.show(api, undefined); // the snapshot says seen
    seen.show(api, 100); // a new event while it is open
    advance(1_000);
    seen.show(undefined, 100); // the app hidden
    advance(5_000);
    assert.deepEqual(sent, ["s1/api"]);
    seen.show(api, 100);
    advance(1_500);
    assert.deepEqual(sent, ["s1/api", "s1/api"]);
  });

  it("badges from the snapshot: a child's dot, the session's total, the list's", () => {
    const snapshot = fixtureSnapshot("s1", { unread: 2, children: [{ name: "api", profile: "repo", state: "working", label: "working", elapsedSec: 1, questions: [], reviews: [], unread: true }, { name: "web", profile: "repo", state: "working", label: "working", elapsedSec: 1, questions: [], reviews: [] }] as any });
    assert.deepEqual(snapshot.children.map((child) => childRow(child).unread), [true, false]);
    assert.equal(sessionView(snapshot, true, T0).unread, 2);
    const cards = sessionCards([{ sessionId: "s1", title: "t", updatedAt: T0, online: true, needsYou: 0, counts: { children: 2, working: 2, asking: 0, reported: 0, done: 0, failed: 0 }, unread: 2 }, { sessionId: "s2", title: "u", updatedAt: T0, online: true, needsYou: 0, counts: { children: 0, working: 0, asking: 0, reported: 0, done: 0, failed: 0 } }], T0);
    assert.deepEqual(cards.map((card) => card.unread), [2, 0]);
  });
});
