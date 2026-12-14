// TG-7: the Mini App's Snapshot v1 from the lead's flock (pi-extension/subagents/miniapp-snapshot.ts) and the shared
// module (miniapp/shared/snapshot.ts): plain, scrubbed, bounded, valid for the relay, consistent with the panel's glyphs.
import "./helpers.ts";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { buildSnapshot, scrub, SNAPSHOT_CLOCK_MS } from "../pi-extension/subagents/miniapp-snapshot.ts";
import { setEmoji } from "../pi-extension/subagents/flair.ts";
import { WIDGET_PHASE, widgetGlyph } from "../pi-extension/subagents/panel.ts";
import { CHILD_STATES, FEED_MAX, snapshotKey, snapshotProblem, type ChildState } from "../miniapp/shared/snapshot.ts";
import { at, flock, GOAL, NOW, PHASES } from "./quack-fixtures.ts";
import { FAKE } from "./fake-secrets.ts";

const TOKEN = `${FAKE.telegramTest}12345`;
const RELAY = "f".repeat(64);
const event = (i: number, text: string, child?: string) => ({ v: 1 as const, ts: NOW - 100_000 + i, kind: "report" as const, level: "info" as const, text, ...(child ? { child } : {}) });

function build(over: Partial<Parameters<typeof buildSnapshot>[0]> = {}) {
  const events = [
    ...Array.from({ length: 60 }, (_, i) => event(i, `api reported done on order ${i}`, "api")),
    event(61, "\x1b[31mapi\x1b[0m failed in /Users/mahatas/workspace/secret-repo/src/x.ts", "api"),
    event(62, `leaked bot${TOKEN} and ${TOKEN} and Bearer abc.def and token=hunter2 and ${RELAY} and my-own-secret-value`),
    event(63, "see https://example.com/a/b and ~/notes/plan.md, /fl → c to close, 1/2 checks"),
  ];
  return at(() => buildSnapshot({
    sessionId: "lead-1", title: "ABC-1 · api", cwd: "/Users/mahatas/workspace/api/", now: NOW,
    panel: { flockOn: true, autoSpawn: false, autoClose: true, reviewMode: "ask", telegram: "on", goal: GOAL },
    agents: flock().map((agent) => ({ ...agent, cwd: `/Users/mahatas/workspace/${agent.name}` })), phases: PHASES, events, unread: 2,
    waiting: [{ kind: "approval", text: "Launch api (repo)?\nWork order: /Users/mahatas/x/y" }, { kind: "gate", text: "Review web · order 3?" }, { kind: "lead", text: "Which DB?" }],
    secrets: ["my-own-secret-value"],
    ...over,
  }));
}

describe("Mini App snapshot (TG-7)", () => {
  afterEach(() => setEmoji(false));

  it("is a valid Snapshot v1 for the relay: basename cwd, switches, goal, children, needs-you", () => {
    const snapshot = build();
    assert.equal(snapshotProblem(snapshot, "lead-1"), undefined);
    assert.equal(snapshot.v, 1);
    assert.equal(snapshot.cwd, "api");
    assert.equal(snapshot.updatedAt, Math.floor(NOW / SNAPSHOT_CLOCK_MS) * SNAPSHOT_CLOCK_MS);
    assert.deepEqual(snapshot.switches, { flock: true, autospawn: false, autoclose: true, review: "ask", telegram: "on" });
    assert.deepEqual(snapshot.goal, { objective: "Ship odds v2", status: "active", checks: [{ text: "tests", accepted: true }], ticket: "ABC-1", rev: snapshot.goal!.rev }, "MA-10: with its ticket; rv-55: its revision");
    assert.match(snapshot.goal!.rev!, /^[0-9a-f]{12}$/);
    assert.equal(snapshot.children.length, 8);
    const web = snapshot.children.find((child) => child.name === "web")!;
    assert.equal(web.state, "asking");
    assert.equal(web.profile, "worker");
    assert.deepEqual(web.questions, [{ id: "q-2", text: "Ship v1 or v2?", toUser: true }]);
    assert.equal(snapshot.children.at(-1)!.state, "ready", "ready rows last, as on the panel");
    assert.ok(snapshot.children.every((child) => child.elapsedSec === 61));
    assert.deepEqual(snapshot.needsYou.map((item) => [item.kind, item.child]), [["question", "web"], ["approval", "ops"], ["approval", undefined], ["review", undefined], ["lead", undefined]]);
    assert.equal(snapshot.needsYou[2].text, "Launch api (repo)?", "a dialog's first line");
    assert.equal(snapshot.unread, 2);
  });

  it("no absolute paths, no ANSI, at most 50 feed items (the newest), no secrets", () => {
    const snapshot = build();
    const json = JSON.stringify(snapshot);
    assert.equal(snapshot.feed.length, FEED_MAX);
    assert.match(snapshot.feed.at(-1)!.text, /^see /);
    assert.doesNotMatch(json, /\/Users\/|\/home\/|~\/notes/);
    assert.doesNotMatch(json, /\\u001b|\x1b/);
    for (const secret of [TOKEN, "AAF-fake", "abc.def", "hunter2", RELAY, "my-own-secret-value"]) assert.ok(!json.includes(secret), secret);
    const failed = snapshot.feed.find((item) => item.text.includes("failed in"))!;
    assert.equal(failed.text, "api failed in …/x.ts");
    assert.equal(snapshot.feed.at(-1)!.text, "see https://example.com/a/b and …/plan.md, /fl → c to close, 1/2 checks", "URLs, slash commands and fractions stay");
  });

  it("scrub: one plain line, cut, paths and secret shapes out", () => {
    assert.equal(scrub("a\n\tb\x07  c"), "a b c");
    assert.equal(scrub("x".repeat(400)).length, 300);
    assert.equal(scrub("cwd=/opt/flock/repo done"), "cwd=…/repo done");
    assert.equal(scrub("password: s3cret!"), "password: ‹redacted›");
  });

  it("drops the oldest feed lines, then the last children, to stay under 256 KB", () => {
    const events = Array.from({ length: 50 }, (_, i) => event(i, "x".repeat(300)));
    const snapshot = build({ events, agents: Array.from({ length: 900 }, (_, i) => ({ ...flock()[1], name: `c${i}`, surface: `%x${i}`, questions: new Map([["q-1", { audience: "user", question: "y".repeat(300) }]]) })) });
    assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= 256 * 1024);
    assert.equal(snapshot.feed.length, 0);
    assert.ok(snapshot.children.length < 900 && snapshot.children.length > 100);
  });

  it("M2: needs-you items carry their action (ref, kind, choices, free text) and since; children canOrder; the lead busy", () => {
    const tool = "toolu_01A2b3C4d5E6f7G8h9I0jKlMnOpQ";
    const agents = flock().slice(0, 2).map((agent: any, i: number) => (i === 1 ? { ...agent, questions: new Map([["q-2", { audience: "user", question: "Ship v1 or v2?", options: ["v1", "v2 in /Users/hat/x/y"] }]]) } : agent));
    const asked = { v: 1 as const, ts: NOW - 5_000, kind: "question" as const, level: "warn" as const, child: "web", re: "q-2", text: "web asks YOU: Ship v1 or v2?" };
    const input = {
      agents, events: [asked], busy: true, actions: true,
      waiting: [
        { ref: "launch-3", kind: "approval" as const, text: "🛂 Launch api (repo)?\nmore", since: NOW - 60_000 },
        { ref: "review-2", kind: "gate" as const, text: "🙋 Review web · order 3?", since: NOW - 30_000 },
        { ref: `lead/${tool}`, kind: "lead" as const, text: "Which DB?", since: NOW - 10_000, options: ["Postgres", "SQLite"] },
      ],
    };
    const snapshot = build(input);
    assert.deepEqual(snapshot.needsYou, [
      { kind: "question", child: "web", text: "Ship v1 or v2?", action: { ref: "web/q-2", kind: "answer", choices: ["v1", "v2 in …/y"], allowText: true }, since: NOW - 5_000 },
      { kind: "approval", text: "🛂 Launch api (repo)?", action: { ref: "launch-3", kind: "approve", allowText: false }, since: NOW - 60_000 },
      { kind: "review", text: "🙋 Review web · order 3?", action: { ref: "review-2", kind: "gate", allowText: false }, since: NOW - 30_000 },
      { kind: "lead", text: "Which DB?", action: { ref: `lead/${tool}`, kind: "answer", choices: ["Postgres", "SQLite"], allowText: true }, since: NOW - 10_000 },
    ], "refs stay whole (Pi's own ids), choices are redacted like any text");
    assert.deepEqual(snapshot.lead, { busy: true });
    assert.ok(snapshot.children.every((child) => child.canOrder === true));
    assert.equal(snapshotProblem(snapshot, "lead-1"), undefined);
    // Without Telegram input the app can't act: no descriptors.
    assert.ok(build({ ...input, actions: false }).needsYou.every((item) => !item.action));
  });

  it("M3: a review decision carries its child, commit and report's time; a child its latest report's time", () => {
    const sha = "4f2a9c1e88d0b1a2c3d4e5f60718293a4b5c6d7e";
    const reports = [
      { v: 1 as const, ts: NOW - 9_000, kind: "report" as const, level: "info" as const, child: "web", text: "web reported done", commit: "0".repeat(40) },
      { v: 1 as const, ts: NOW - 5_000, kind: "report" as const, level: "info" as const, child: "web", text: "web reported done again", commit: sha },
      { v: 1 as const, ts: NOW - 1_000, kind: "report" as const, level: "info" as const, child: "web", text: "web reported partial" },
    ];
    const snapshot = build({ events: reports, actions: true, waiting: [{ ref: "review-3", kind: "gate" as const, text: "🙋 Review web · wo-2 · round 1?", since: NOW - 2_000, child: "web", commit: sha }] });
    const gate = snapshot.needsYou.find((item) => item.kind === "review")!;
    assert.deepEqual([gate.child, gate.commit, gate.reportAt], ["web", sha, NOW - 5_000], "the report of that commit");
    assert.equal(snapshot.children.find((child) => child.name === "web")!.reportAt, NOW - 1_000, "its latest");
    assert.equal(snapshot.children.find((child) => child.name === "api")!.reportAt, undefined);
    // rv-44: a report the gate still holds (not in the log): its held time, to fetch it as a report.
    const other = "1".repeat(40);
    const held = build({ events: reports, actions: true, held: [{ child: "web", sha: other, at: NOW - 500 }], waiting: [{ ref: "review-4", kind: "gate" as const, text: "🙋 Review web?", child: "web", commit: other }] });
    assert.deepEqual([held.needsYou.find((item) => item.kind === "review")!.commit, held.needsYou.find((item) => item.kind === "review")!.reportAt], [other, NOW - 500]);
  });

  it("its key ignores the clock: the same flock 15 s later is no change; a new event is", () => {
    const first = build();
    const later = build({ now: NOW + SNAPSHOT_CLOCK_MS });
    assert.notEqual(first.updatedAt, later.updatedAt);
    assert.equal(snapshotKey(first), snapshotKey(later));
    assert.notEqual(snapshotKey(first), snapshotKey(build({ unread: 3 })));
  });

  it("the app's state emoji are the panel's (emoji on; working is the header's duck)", () => {
    setEmoji(true);
    assert.deepEqual(Object.keys(CHILD_STATES).sort(), Object.keys(WIDGET_PHASE).sort());
    for (const state of Object.keys(WIDGET_PHASE) as ChildState[]) {
      if (WIDGET_PHASE[state] === "working") assert.equal(CHILD_STATES[state].emoji, "🦆", state);
      else assert.equal(CHILD_STATES[state].emoji, widgetGlyph(state, 0, true), state);
    }
  });
});
