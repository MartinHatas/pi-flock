// The session screen as an app shell: where each segment opens (the Lead at its newest message, the others at their
// top), each segment's place kept for the visit, the last segment restored, and the Lead's new messages followed at the
// bottom or counted on a "↓ New messages" pill when scrolled up; "Load earlier" keeps the first bubble in place.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { anchorShift, NewMessages, nearBottom, NEAR_BOTTOM_PX, openAt, ScrollMemory } from "../miniapp/web/scroll.ts";

describe("layout: where a segment opens", () => {
  it("the Lead at the bottom (first time, or left at the bottom); left scrolled up: there", () => {
    assert.equal(openAt("lead", undefined), "bottom");
    assert.equal(openAt("lead", { y: 900, atBottom: true }), "bottom", "new messages since: still the newest");
    assert.equal(openAt("lead", { y: 300, atBottom: false }), 300);
  });

  it("every other segment at its top, or where it was left", () => {
    for (const seg of ["children", "goal", "feed"]) {
      assert.equal(openAt(seg, undefined), "top");
      assert.equal(openAt(seg, { y: 420, atBottom: false }), 420);
    }
    assert.equal(openAt("children", { y: 1200, atBottom: true }), 1200, "the bottom is only the Lead's rule");
  });

  it("near the bottom within 80 px", () => {
    assert.equal(NEAR_BOTTOM_PX, 80);
    assert.equal(nearBottom(1000, 800, 1880), true);
    assert.equal(nearBottom(1000, 800, 1881), false);
  });
});

describe("layout: places kept for the visit", () => {
  it("each segment's own place; the last segment; per session", () => {
    const memory = new ScrollMemory();
    memory.save("s1", "lead", { y: 300, atBottom: false });
    memory.save("s1", "children", { y: 120, atBottom: false });
    assert.equal(memory.lastSegment("s1"), "children");
    assert.equal(memory.openAt("s1", "lead"), 300);
    assert.equal(memory.openAt("s1", "children"), 120);
    assert.equal(memory.openAt("s1", "feed"), "top");
    assert.equal(memory.openAt("s2", "lead"), "bottom");
    assert.equal(memory.lastSegment("s2"), undefined);
    memory.chose("s1", "goal");
    assert.equal(memory.lastSegment("s1"), "goal");
    memory.save("s1", "lead", { y: 5000, atBottom: true });
    assert.equal(memory.openAt("s1", "lead"), "bottom");
  });
});

describe("layout: the new messages pill", () => {
  it("only when scrolled up and a reply arrives; at the bottom the reply is followed; reaching the bottom clears it", () => {
    const news = new NewMessages();
    assert.equal(news.arrived("s1", 1, true), "follow");
    assert.equal(news.pill("s1"), undefined);
    assert.equal(news.arrived("s1", 0, false), "none", "nothing new: no pill");
    assert.equal(news.pill("s1"), undefined);
    assert.equal(news.arrived("s1", 1, false), "pill");
    assert.equal(news.pill("s1"), "↓ 1 new message");
    assert.equal(news.arrived("s1", 2, false), "pill");
    assert.equal(news.pill("s1"), "↓ 3 new messages");
    assert.equal(news.pill("s2"), undefined, "per session");
    assert.equal(news.reachedBottom("s1"), true);
    assert.equal(news.pill("s1"), undefined);
    assert.equal(news.reachedBottom("s1"), false);
    news.arrived("s1", 1, false);
    assert.equal(news.arrived("s1", 1, true), "follow", "back at the bottom: followed, the pill goes");
    assert.equal(news.pill("s1"), undefined);
  });
});

describe("layout: Load earlier keeps the first bubble in place", () => {
  it("the scroll to add is how far that bubble moved", () => {
    assert.equal(anchorShift({ key: "lead:1", top: 140 }, 1940), 1800);
    assert.equal(anchorShift({ key: "lead:1", top: 140 }, 140), 0);
    assert.equal(anchorShift(undefined, 500), 0);
    assert.equal(anchorShift({ key: "lead:1", top: 140 }, undefined), 0, "gone: nothing to keep");
  });
});

describe("layout: the shell's CSS and wiring", () => {
  const css = readFileSync(new URL("../miniapp/web/app.css", import.meta.url), "utf8");
  const app = readFileSync(new URL("../miniapp/web/app.ts", import.meta.url), "utf8");
  it("a sticky top (header and segments) in the page scroll; the compose bar fixed at the bottom above the safe area", () => {
    assert.match(css, /\.shell-top \{[^}]*position: sticky;[^}]*top: 0;/);
    assert.match(css, /\.composebar \{[^}]*position: fixed;[^}]*bottom: 0;/);
    assert.match(css, /scroll-padding-top: var\(--shell-top-h/);
  });
  it("smooth scrolls respect reduced motion; the keyboard keeps a focused field in view", () => {
    assert.match(app, /prefers-reduced-motion: reduce/);
    assert.match(app, /onEvent\?\.\("viewportChanged"/);
    assert.match(app, /addEventListener\("focusin"/);
  });
});
