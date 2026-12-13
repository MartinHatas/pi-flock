// TG-7: the Mini App's web side: it builds (esbuild, the same build as the Dockerfile's), and its DOM-free view-model.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { build } from "../miniapp/build.mjs";
import type { SessionSummary, Snapshot } from "../miniapp/shared/snapshot.ts";
import { ago, childView, feedChildren, feedRows, formatElapsed, goalOpen, needsYouGrew, reviewChip, sessionCards, sessionView, setGoalOpen, startRoutes } from "../miniapp/web/model.ts";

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

  it("rv-40: the goal's checks stay open across live refreshes (per session) until the user closes them", () => {
    assert.equal(sessionView(SNAPSHOT, true, T).goal!.open, false);
    setGoalOpen("lead-1", true);
    const refreshed = { ...SNAPSHOT, updatedAt: T + 2_000, unread: 3 };
    assert.equal(sessionView(refreshed, true, T + 2_000).goal!.open, true);
    assert.equal(sessionView({ ...SNAPSHOT, sessionId: "lead-2" }, true, T).goal!.open, false, "another session's goal");
    setGoalOpen("lead-1", false);
    assert.equal(goalOpen("lead-1"), false);
    assert.equal(sessionView(refreshed, true, T).goal!.open, false);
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
    assert.equal(needsYouGrew(undefined, [{ text: "a" }]), false, "not on the first load");
    assert.equal(needsYouGrew([{ text: "a" }], [{ text: "a" }]), false);
    assert.equal(needsYouGrew([{ text: "a" }], [{ text: "a" }, { text: "b" }]), true);
    assert.equal(needsYouGrew([{ text: "a" }, { text: "b" }], [{ text: "b" }]), false);
    assert.deepEqual(startRoutes("?session=lead-1"), [{ view: "sessions" }, { view: "session", id: "lead-1", tab: "children" }]);
    assert.deepEqual(startRoutes("", "s_lead-2"), [{ view: "sessions" }, { view: "session", id: "lead-2", tab: "children" }]);
    assert.deepEqual(startRoutes(""), [{ view: "sessions" }]);
  });
});
