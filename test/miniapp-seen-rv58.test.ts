// rv-58 (MA-13 review): a seen goes only from an app Telegram has active and a session that can act, checked as it is
// sent; a newer unread event during the same visit (unread → unread, a later `unreadAt`) is seen again after the dwell.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { buildSnapshot } from "../pi-extension/subagents/miniapp-snapshot.ts";
import { SeenDwell, seenTarget } from "../miniapp/web/seen.ts";
import { at, flock, NOW, PHASES } from "./quack-fixtures.ts";

function dwell(may: (sessionId: string) => boolean = () => true) {
  let now = 0;
  const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  const sent: string[] = [];
  const seen = new SeenDwell({
    send: (sessionId, child) => void sent.push(`${sessionId}/${child}`),
    may,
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
const ok = { visible: true, active: true, blocked: () => undefined };

describe("rv-58 1: only while Telegram has the app active", () => {
  it("the child shown counts only when visible, active in Telegram and able to act", () => {
    const route = { view: "child", id: "s1", child: "api" };
    assert.deepEqual(seenTarget(route, ok), api);
    assert.equal(seenTarget(route, { ...ok, active: false }), undefined, "deactivated: another Mini App tab");
    assert.equal(seenTarget(route, { ...ok, visible: false }), undefined);
    assert.equal(seenTarget(route, { ...ok, blocked: () => "offline" }), undefined);
    assert.equal(seenTarget({ view: "session", id: "s1" }, ok), undefined);
  });

  it("deactivated before 1.5 s: the render after it stops the count; inactive at dispatch: nothing sent", () => {
    const { seen, sent, advance } = dwell();
    seen.show(api, 100);
    advance(1_000);
    seen.show(seenTarget({ view: "child", id: "s1", child: "api" }, { ...ok, active: false }), 100);
    advance(5_000);
    assert.deepEqual(sent, []);
    let active = true;
    const gated = dwell(() => active);
    gated.seen.show(api, 100);
    active = false; // isActive false, no event seen yet
    gated.advance(1_500);
    assert.deepEqual(gated.sent, []);
  });

  it("the app listens to Telegram's deactivated and checks isActive at dispatch", () => {
    const source = readFileSync(new URL("../miniapp/web/app.ts", import.meta.url), "utf8");
    assert.match(source, /onEvent\?\.\("deactivated"/);
    assert.match(source, /isActive/);
  });
});

describe("rv-58 2: blocked between scheduling and dispatch", () => {
  it("rechecked right before the POST: nothing sent; once it can act again, the next visit's dwell sends", () => {
    let blocked = false;
    const { seen, sent, advance } = dwell(() => !blocked);
    seen.show(api, 100);
    advance(1_000);
    blocked = true; // the list said offline; no render yet
    advance(500);
    assert.deepEqual(sent, []);
    blocked = false;
    seen.show(api, 100); // the next render: armed again
    advance(1_500);
    assert.deepEqual(sent, ["s1/api"]);
  });
});

describe("rv-58 3: a newer unread during the visit", () => {
  it("unread → unread with a later unreadAt re-arms: one more seen after the dwell; the same unreadAt doesn't", () => {
    const { seen, sent, advance } = dwell();
    seen.show(api, 100);
    advance(1_500);
    assert.deepEqual(sent, ["s1/api"]);
    seen.show(api, 100); // the snapshot didn't follow yet: nothing new
    advance(5_000);
    assert.deepEqual(sent, ["s1/api"]);
    seen.show(api, 200); // a new event, never seen as read in between
    advance(1_499);
    assert.deepEqual(sent, ["s1/api"]);
    advance(1);
    assert.deepEqual(sent, ["s1/api", "s1/api"]);
    seen.show(api, undefined);
    advance(5_000);
    assert.equal(sent.length, 2);
  });

  it("the snapshot carries unreadAt: the child's newest event time, while unread", () => {
    const agents = flock();
    const built = at(() => buildSnapshot({ sessionId: "lead-1", title: "t", cwd: "/r", now: NOW, panel: { flockOn: true, autoSpawn: false }, agents, phases: PHASES, events: [], unread: 1, unreadAt: { [agents[1].name]: NOW - 5_000 }, waiting: [] }));
    const child = built.children.find((item) => item.name === agents[1].name)!;
    assert.equal(child.unread, true);
    assert.equal(child.unreadAt, NOW - 5_000);
    assert.ok(built.children.filter((item) => item.name !== agents[1].name).every((item) => item.unreadAt === undefined && item.unread === undefined));
  });
});
