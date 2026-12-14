// TG-7: the Mini App's web side: it builds (esbuild, the same build as the Dockerfile's), and its DOM-free view-model.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { build } from "../miniapp/build.mjs";
import type { SessionSummary, Snapshot } from "../miniapp/shared/snapshot.ts";
import {
  advance, ago, childView, composeView, feedChildren, feedRows, formatElapsed, hapticFor, initialTab, mergedFeed, needsBadge, needsCards, needsGrew, openingRoutes,
  pendingView, reviewChip, sessionCards, sessionView, startRoutes, type NeedsCard, type Pending,
} from "../miniapp/web/model.ts";

const T = new Date(2026, 11, 13, 14, 5).getTime();
const counts = (over = {}) => ({ children: 0, working: 0, asking: 0, reported: 0, done: 0, failed: 0, ...over });
const SNAPSHOT: Snapshot = {
  v: 1, sessionId: "lead-1", title: "ABC-1 · api", cwd: "api", updatedAt: T,
  switches: { flock: true, autospawn: false, autoclose: true, review: "ask", telegram: "error" },
  goal: { objective: "Ship v2", status: "active", checks: [{ text: "tests", accepted: true }, { text: "docs", accepted: false }] },
  children: [
    { name: "api", profile: "repo", state: "working", label: "working", elapsedSec: 65, order: "wo-3", branch: "feat/ABC-1", commit: "abcdef1234567", questions: [], reviews: [{ id: "rv-1", verdict: "BLOCK", p0: 1, p1: 2, model: "gpt-5" }, { id: "rv-2", verdict: "running", p0: 0, p1: 0, model: "" }] },
    { name: "web", profile: "worker", state: "asking", label: "asking · question 2 → YOU", elapsedSec: 3700, questions: [{ id: "q-2", text: "Ship v1 or v2?", toUser: true }], reviews: [] },
  ],
  feed: [{ at: T - 60_000, child: "api", kind: "report", text: "api reported done" }, { at: T - 30_000, child: "web", kind: "question", text: "web asks YOU" }, { at: T - 1_000, kind: "note", text: "goal set" }],
  unread: 1, needsYou: [{ kind: "question", child: "web", text: "Ship v1 or v2?" }],
};

describe("Mini App web (TG-7)", () => {
  it("builds: index.html loads Telegram's script and app.js; app.js and app.css are bundled; no innerHTML; the relay bundle too", async () => {
    const out = mkdtempSync(join(tmpdir(), "flock-miniapp-build-"));
    try {
      await build(out);
      const html = readFileSync(join(out, "web/index.html"), "utf8");
      assert.match(html, /<script src="https:\/\/telegram\.org\/js\/telegram-web-app\.js\?\d+"><\/script>/);
      assert.match(html, /<script src="app\.js" defer><\/script>/);
      const js = readFileSync(join(out, "web/app.js"), "utf8");
      assert.ok(js.length > 2_000);
      assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|document\.write/, "text nodes only");
      assert.match(readFileSync(join(out, "web/app.css"), "utf8"), /--tg-theme-bg-color/);
      assert.ok(existsSync(join(out, "relay.mjs")));
      // MA-7: the app and its relay carry the same build id (a hash of their sources): Health says when they differ.
      const { buildId } = await import("../miniapp/build.mjs");
      const id = buildId();
      assert.match(id, /^[0-9a-f]{12}$/);
      assert.ok(js.includes(`"${id}"`) && readFileSync(join(out, "relay.mjs"), "utf8").includes(`"${id}"`), "both bundles");
      assert.ok(!js.includes("__FLOCK_BUILD__"));
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("the Dockerfile builds with the esbuild the lockfile pins", () => {
    const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
    const docker = readFileSync(new URL("../miniapp/Dockerfile", import.meta.url), "utf8");
    assert.match(docker, new RegExp(`ARG ESBUILD_VERSION=${lock.packages["node_modules/esbuild"].version.replace(/\./g, "\\.")}\\n`));
  });

  it("formats time: elapsed, ago", () => {
    assert.equal(formatElapsed(65), "1:05");
    assert.equal(formatElapsed(3700), "1:01:40");
    assert.equal(formatElapsed(-3), "0:00");
    assert.equal(ago(T - 2_000, T), "just now");
    assert.equal(ago(T - 42_000, T), "42 s ago");
    assert.equal(ago(T - 5 * 60_000, T), "5 min ago");
    assert.equal(ago(T - 3 * 3_600_000, T), "3 h ago");
  });

  it("sessions: needs-you first, then online, then newest; counts with flock's emoji", () => {
    const list: SessionSummary[] = [
      { sessionId: "old", title: "old", updatedAt: T - 9_000, online: false, needsYou: 0, counts: counts() },
      { sessionId: "on", title: "on", updatedAt: T - 8_000, online: true, needsYou: 0, counts: counts({ children: 3, working: 2, done: 1 }) },
      { sessionId: "needs", title: "needs", updatedAt: T - 99_000, online: false, needsYou: 2, counts: counts({ children: 1, asking: 1 }) },
    ];
    const cards = sessionCards(list, T);
    assert.deepEqual(cards.map((card) => card.id), ["needs", "on", "old"]);
    assert.deepEqual(cards[1].counts, [{ emoji: "🦆", n: 2, label: "working" }, { emoji: "🏁", n: 1, label: "done" }]);
    assert.equal(cards[0].updated, "1 min ago");
  });

  it("session: goal progress, switches, needs-you, children with glyphs, chips and branch@commit", () => {
    const view = sessionView(SNAPSHOT, true, T);
    assert.deepEqual(view.goal && [view.goal.done, view.goal.total], [1, 2]);
    assert.deepEqual(view.switches.map((item) => [item.name, item.on]), [["flock", true], ["autospawn", false], ["autoclose", true], ["review", true], ["telegram", true]]);
    assert.deepEqual(view.needsYou, [{ icon: "❓", child: "web", text: "Ship v1 or v2?" }]);
    const [api, web] = view.children;
    assert.deepEqual([api.emoji, api.tone, api.order, api.ref], ["🦆", "working", "order 3", "feat/ABC-1@abcdef1"]);
    assert.deepEqual(api.review, { id: "rv-2", text: "reviewing", tone: "running", model: "" });
    assert.deepEqual([web.emoji, web.tone, web.questions, web.toUser], ["❓", "question", 1, true]);
  });

  it("child: questions, reviews newest first with verdict tones, its own events", () => {
    const view = childView(SNAPSHOT, "api", T)!;
    assert.deepEqual(view.reviews.map((review) => [review.id, review.tone, review.text]), [["rv-2", "running", "reviewing"], ["rv-1", "block", "BLOCK · 1 P0 · 2 P1"]]);
    assert.deepEqual(view.feed.map((row) => row.text), ["api reported done"]);
    assert.equal(childView(SNAPSHOT, "gone", T), undefined);
    assert.equal(reviewChip({ id: "rv-3", verdict: "OK with notes", p0: 0, p1: 0, model: "m" }).tone, "notes");
    assert.equal(reviewChip({ id: "rv-4", verdict: "lost", p0: 0, p1: 0, model: "m" }).tone, "failed");
  });

  it("feed: newest first, filtered by child; its children for the filter", () => {
    assert.deepEqual(feedRows(SNAPSHOT.feed, T).map((row) => [row.at, row.icon, row.text]), [["14:04", "📌", "goal set"], ["14:04", "❓", "web asks YOU"], ["14:04", "📨", "api reported done"]]);
    assert.deepEqual(feedRows(SNAPSHOT.feed, T, "web").map((row) => row.text), ["web asks YOU"]);
    assert.deepEqual(feedChildren(SNAPSHOT.feed), ["api", "web"]);
  });

  it("haptics only for something new waiting on you; start routes from ?session= or a s_ start param", () => {
    const card = (key: string, online = true) => ({ key, online }) as NeedsCard;
    assert.equal(needsGrew(undefined, [card("a")]).grew, false, "not on the first load");
    assert.equal(needsGrew(new Set(["a"]), [card("a")]).grew, false);
    assert.equal(needsGrew(new Set(["a"]), [card("a"), card("b")]).grew, true);
    assert.equal(needsGrew(new Set(["a", "b"]), [card("b")]).grew, false);
    assert.equal(needsGrew(new Set(["a"]), [card("a"), card("c", false)]).grew, false, "an offline session's item can't be acted on");
    assert.deepEqual(startRoutes("?session=lead-1"), [{ view: "tabs", tab: "sessions" }, { view: "session", id: "lead-1", seg: "children", auto: true }]);
    assert.deepEqual(startRoutes("", "s_lead-2"), [{ view: "tabs", tab: "sessions" }, { view: "session", id: "lead-2", seg: "children", auto: true }]);
    assert.deepEqual(startRoutes(""), [{ view: "tabs", tab: "sessions" }]);
  });

  // ── M2 ──
  const ACTIONABLE: Snapshot = {
    ...SNAPSHOT, lead: { busy: true },
    needsYou: [
      { kind: "question", child: "web", text: "Ship v1 or v2?", since: T - 120_000, action: { ref: "web/q-2", kind: "answer", choices: ["v1", "v2"], allowText: true } },
      { kind: "approval", text: "🛂 Launch api (repo)?", since: T - 600_000, action: { ref: "launch-1", kind: "approve", allowText: false } },
      { kind: "approval", child: "ops", text: "ops waits for a launch approval in its pane" },
    ],
  };
  const summary = (id: string, online: boolean, needsYou = 0): SessionSummary => ({ sessionId: id, title: id, updatedAt: T, online, needsYou, counts: counts() });

  it("M2 tabs: Needs you when anything waits, else the remembered tab (never an empty Needs you), else Sessions; a deep link wins", () => {
    assert.equal(initialTab(2, { tab: "feed" }), "needs");
    assert.equal(initialTab(0, { tab: "feed" }), "feed");
    assert.equal(initialTab(0, { tab: "needs" }), "sessions");
    assert.equal(initialTab(0, undefined), "sessions");
    assert.deepEqual(openingRoutes([{ view: "tabs", tab: "sessions" }], 0, { tab: "feed", session: "lead-1" }, ["lead-1"]), [{ view: "tabs", tab: "feed" }, { view: "session", id: "lead-1", seg: "children", auto: true }]);
    assert.deepEqual(openingRoutes([{ view: "tabs", tab: "sessions" }], 0, { session: "gone" }, ["lead-1"]), [{ view: "tabs", tab: "sessions" }], "a remembered session that ended");
    assert.deepEqual(openingRoutes([{ view: "tabs", tab: "sessions" }], 3, { tab: "feed", session: "lead-1" }, ["lead-1"]), [{ view: "tabs", tab: "needs" }], "needs you first");
    const deep = startRoutes("?session=lead-9");
    assert.equal(openingRoutes(deep, 3, { tab: "feed" }, ["lead-1"]), deep);
  });

  it("M2 needs-you cards: every session's items, online first then oldest waiting; actions off (and why) offline; the badge counts online ones", () => {
    const list = needsCards([{ summary: summary("off", false, 1), snapshot: { ...ACTIONABLE, sessionId: "off" } }, { summary: summary("lead-1", true, 3), snapshot: ACTIONABLE }], T);
    assert.deepEqual(list.map((card) => [card.sessionId, card.label, card.waited, !!card.action, card.disabled]), [
      ["lead-1", "Launch approval", "10 min", true, undefined], ["lead-1", "Question", "2 min", true, undefined], ["lead-1", "Launch approval", undefined, false, undefined],
      ["off", "Launch approval", "10 min", true, "Pi is offline: actions are off until the session is back."], ["off", "Question", "2 min", true, "Pi is offline: actions are off until the session is back."], ["off", "Launch approval", undefined, false, undefined],
    ]);
    assert.equal(list[1].key, "lead-1:web/q-2", "stable across refreshes");
    // rv-43 nit: the kind's emoji is on the label only, never again in the text (a VS16 or ZWJ form included).
    for (const text of ["🙋 Review api · order 3?", "🙋\uFE0F Review api · order 3?", "🙋\u200D\u2642\uFE0F Review api · order 3?"]) {
      const [card] = needsCards([{ summary: summary("lead-1", true, 1), snapshot: { ...ACTIONABLE, needsYou: [{ kind: "review", text, action: { ref: "review-1", kind: "gate", allowText: false } }] } }], T);
      assert.deepEqual([card.icon, card.label, card.text], ["🙋", "Review decision", "Review api · order 3?"], JSON.stringify(text));
    }
    assert.equal(needsBadge(list), 3);
    assert.match(needsCards([{ summary: summary("lead-1", true), snapshot: ACTIONABLE }], T, false)[0].disabled!, /No connection/);
  });

  it("M2 optimistic states: sending → queued → done (success haptic), never back from settled; a failed POST may retry with its id", () => {
    let pending: Pending = { id: "a1", key: "k", said: "v2", status: "sending", at: T };
    assert.deepEqual(pendingView(pending), { tone: "busy", text: "Sending v2…", settled: false, retry: false });
    pending = advance(pending, "queued");
    assert.equal(pendingView(pending).text, "Sent · waiting for Pi…");
    assert.equal(hapticFor("picked", "done"), "success");
    const done = advance(advance(pending, "picked"), "done", "✓ v2");
    assert.deepEqual(pendingView(done), { tone: "ok", text: "✓ v2", settled: true, retry: false });
    assert.equal(advance(done, "queued"), done, "a late poll can't undo it");
    assert.equal(advance(done, "error"), done);
    const already = advance(pending, "already", "already answered: answered in TUI: v1");
    assert.deepEqual([pendingView(already).tone, pendingView(already).text], ["warn", "already answered: answered in TUI: v1"]);
    assert.equal(hapticFor("queued", "already"), "warning");
    const failed = advance({ ...pending, status: "sending" }, "failed", "Pi is offline: not sent.");
    assert.deepEqual(pendingView(failed), { tone: "error", text: "Pi is offline: not sent.", settled: true, retry: true });
    assert.equal(hapticFor("sending", "failed"), "error");
    assert.equal(advance(failed, "sending").status, "sending", "a retry");
    assert.equal(advance(failed, "sending").message, undefined);
    assert.equal(pendingView(advance(pending, "expired", "Pi didn't take it within 2 min")).retry, true);
  });

  it("M2 compose: steer vs new turn from `busy`; orders and answers; empty, over 4000 or offline can't send, and say why", () => {
    const online = { online: true, network: true };
    assert.deepEqual([composeView({ kind: "steer" }, "x", { ...online, busy: true }).label, composeView({ kind: "steer" }, "x", { ...online, busy: false }).label], ["Steer", "Start a turn"]);
    assert.equal(composeView({ kind: "steer" }, "x", { ...online, busy: true }).title, "Steer the lead");
    assert.deepEqual(composeView({ kind: "order", child: "api" }, "run tests", online), { title: "Order api", label: "Send order", placeholder: "What should api do next?", canSend: true, count: "9/4000", over: false });
    assert.equal(composeView({ kind: "answer", ref: "web/q-2", prompt: "?" }, "v3", online).label, "Send answer");
    assert.equal(composeView({ kind: "steer" }, "   ", online).canSend, false);
    const long = composeView({ kind: "steer" }, "x".repeat(4001), online);
    assert.deepEqual([long.canSend, long.over, long.reason], [false, true, "At most 4000 characters."]);
    const off = composeView({ kind: "steer" }, "hi", { online: false, network: true });
    assert.deepEqual([off.canSend, off.reason], [false, "Pi is offline: actions are off until the session is back."]);
    assert.match(composeView({ kind: "steer" }, "hi", { online: true, network: false }).reason!, /No connection/);
  });

  it("M2 feed tab: every session's events newest first, with the session; filtered by one", () => {
    const sessions = [{ summary: summary("lead-1", true), snapshot: SNAPSHOT }, { summary: summary("lead-2", true), snapshot: { ...SNAPSHOT, sessionId: "lead-2", feed: [{ at: T - 10_000, kind: "report", text: "two reported" }] } }];
    const rows = mergedFeed(sessions, T);
    assert.deepEqual(rows.map((row) => [row.session, row.text]), [["lead-1", "goal set"], ["lead-2", "two reported"], ["lead-1", "web asks YOU"], ["lead-1", "api reported done"]]);
    assert.deepEqual(mergedFeed(sessions, T, "lead-2").map((row) => row.text), ["two reported"]);
  });
});
