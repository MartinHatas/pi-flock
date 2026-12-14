// TG-7 M3: the web view-model for the new views (miniapp/web/model.ts): diff summary, bars and collapse rules, the
// report's sections and its safe markdown subset (no HTML ever), the timeline's verdicts and fixes chain, the
// BottomButton per view, fetch progress, and deep links.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DiffArtifact, ReportArtifact, TimelineArtifact } from "../miniapp/shared/snapshot.ts";
import { bottomButtons, diffView, fetchProgress, gateForView, inline, markdown, reportView, startRoutes, timelineView, type NeedsCard, type Route } from "../miniapp/web/model.ts";
import { ArtifactStore } from "../miniapp/web/artifacts.ts";

const T = new Date(2026, 11, 14, 9, 30).getTime();
const lines = (n: number, t: "+" | "-" | " " = "+") => Array.from({ length: n }, (_, i) => ({ t, s: `line ${i}` }));
const DIFF: DiffArtifact = {
  kind: "diff", child: "api", commit: "4f2a9c1e88d0b1a2", base: "main",
  stat: [{ file: "src/odds.ts", added: 30, removed: 10 }, { file: "big.json", added: 600, removed: 0 }, { file: "logo.png", added: 0, removed: 0, binary: true }],
  files: [
    { file: "src/odds.ts", hunks: [{ header: "@@ -1,10 +1,30 @@", lines: [...lines(30), ...lines(10, "-")] }] },
    { file: "big.json", hunks: [{ header: "@@ -0,0 +1,600 @@", lines: lines(600) }] },
    { file: "logo.png", hunks: [], binary: true },
  ],
};

describe("M3 web view-model", () => {
  it("diff: totals, a +/− bar per file, binary noted, large files collapsed until tapped; truncated says why", () => {
    const view = diffView(DIFF, new Set());
    assert.deepEqual(view.summary, { files: 3, added: 630, removed: 10, text: "3 files · +630 −10" });
    assert.deepEqual(view.list.map((row) => [row.file, row.added, row.removed, row.plus, row.minus, row.binary]), [
      ["src/odds.ts", 30, 10, 4, 1, false], ["big.json", 600, 0, 5, 0, false], ["logo.png", 0, 0, 0, 0, true],
    ]);
    assert.deepEqual(view.files.map((file) => [file.file, file.lines, file.collapsed]), [["src/odds.ts", 40, false], ["big.json", 600, true], ["logo.png", 0, false]]);
    assert.equal(diffView(DIFF, new Set(["big.json"])).files[1].collapsed, false, "expanded by a tap");
    assert.equal(view.banner, undefined);
    const stat = diffView({ ...DIFF, files: [], truncated: true, note: "diff too large (stat only)" }, new Set());
    assert.equal(stat.banner, "diff too large (stat only)");
    assert.deepEqual(stat.files.map((file) => [file.file, file.lines, file.statOnly]), [["src/odds.ts", 0, true], ["big.json", 0, true], ["logo.png", 0, true]]);
  });

  it("diff: progressive rendering past ~2k lines: a budget of lines shown, the rest behind `Show more`", () => {
    const huge: DiffArtifact = { ...DIFF, files: Array.from({ length: 10 }, (_, i) => ({ file: `f${i}.ts`, hunks: [{ header: "@@", lines: lines(300) }] })) };
    const first = diffView(huge, new Set(huge.files.map((file) => file.file)), 2_000);
    assert.equal(first.shownLines, 2_000);
    assert.equal(first.more, 1_000);
    assert.deepEqual(first.files.map((file) => file.shown), [300, 300, 300, 300, 300, 300, 200, 0, 0, 0]);
    const all = diffView(huge, new Set(huge.files.map((file) => file.file)), 4_000);
    assert.equal(all.more, 0);
  });

  it("markdown subset: headings, lists, `code`, fences, **bold**, http(s) links only; raw HTML stays text", () => {
    const blocks = markdown("# Title\nSome **bold** and `code` and [spec](https://example.com/x) and [bad](javascript:alert(1)).\n\n- one\n- two <b>three</b>\n1. first\n\n```ts\n<script>alert(1)</script>\n```\nSee http://a.example/b.");
    assert.deepEqual(blocks.map((block) => block.t), ["h", "p", "ul", "ol", "code", "p"]);
    assert.deepEqual(blocks[0], { t: "h", level: 1, inline: [{ t: "text", s: "Title" }] });
    assert.deepEqual((blocks[1] as any).inline, [
      { t: "text", s: "Some " }, { t: "b", s: "bold" }, { t: "text", s: " and " }, { t: "code", s: "code" }, { t: "text", s: " and " },
      { t: "a", href: "https://example.com/x", s: "spec" }, { t: "text", s: " and [bad](javascript:alert(1))." },
    ]);
    assert.deepEqual((blocks[2] as any).items[1], [{ t: "text", s: "two <b>three</b>" }]);
    assert.deepEqual(blocks[4], { t: "code", lang: "ts", text: "<script>alert(1)</script>" });
    assert.deepEqual((blocks[5] as any).inline, [{ t: "text", s: "See " }, { t: "a", href: "http://a.example/b", s: "http://a.example/b" }, { t: "text", s: "." }]);
    assert.deepEqual(inline("[x](HTTPS://ok.example) [y](data:text/html,hi) [z](//evil)"), [
      { t: "a", href: "HTTPS://ok.example", s: "x" }, { t: "text", s: " [y](data:text/html,hi) [z](//evil)" },
    ]);
    // Every node is data: no field holds markup to parse.
    assert.ok(JSON.stringify(blocks).includes("<script>"), "kept as text, never as HTML");
  });

  it("report: status chip, branch@commit, sections as blocks, View diff when it has a commit", () => {
    const report: ReportArtifact = { kind: "report", child: "api", at: T, title: "api ✓ reported done on order 3", status: "done", re: "wo-3", branch: "feat/x", commit: "4f2a9c1e88d0", sections: [{ heading: "Status", text: "done" }, { heading: "Changes", text: "- a\n- b" }] };
    const view = reportView(report);
    assert.deepEqual([view.status, view.tone, view.ref, view.order, view.commit], ["done", "done", "feat/x@4f2a9c1", "order 3", "4f2a9c1e88d0"]);
    assert.deepEqual(view.sections.map((section) => [section.heading, section.blocks[0].t]), [["Status", "p"], ["Changes", "ul"]]);
    assert.equal(reportView({ ...report, status: "blocked", commit: undefined, branch: undefined }).tone, "failed");
  });

  it("timeline: icons, verdict chips, the `↻ fixes rv-N` chain to its review, what a tap opens", () => {
    const timeline: TimelineArtifact = { kind: "timeline", child: "api", items: [
      { at: T, kind: "order", id: "wo-1", title: "api ← you: order 1 · odds v2" },
      { at: T + 1, kind: "report", id: "wo-1", title: "reported done", status: "done", commit: "abc1234def" },
      { at: T + 2, kind: "review", id: "rv-1", title: "review rv-1", verdict: "BLOCK", p0: 1, p1: 2, commit: "abc1234def" },
      { at: T + 3, kind: "order", id: "wo-2", title: "fix it", fixes: "rv-1" },
      { at: T + 4, kind: "review", id: "rv-2", title: "review rv-2", verdict: "OK", p0: 0, p1: 0 },
      { at: T + 5, kind: "note", title: "closed" },
    ] };
    const view = timelineView(timeline, T + 60_000);
    assert.deepEqual(view.map((item) => [item.icon, item.chip?.text, item.chip?.tone]), [
      ["📝", undefined, undefined], ["📨", "done", "ok"], ["🦉", "✗ BLOCK 1·P0 2·P1", "block"], ["📝", undefined, undefined], ["🦉", "✓ OK", "ok"], ["📌", undefined, undefined],
    ]);
    assert.deepEqual(view[3].fixes, { label: "↻ fixes rv-1", index: 2 });
    assert.deepEqual([view[1].opens, view[2].opens, view[0].opens], [{ report: T + 1, diff: "abc1234def" }, { diff: "abc1234def" }, undefined]);
    assert.equal(view[0].time, "09:30");
  });

  it("BottomButton per view: a report of a child waiting on a gate → Review / Skip; else View diff; a diff → Back to report; none elsewhere", () => {
    const report: Route = { view: "report", id: "s", child: "api", at: T };
    const gate = { ref: "review-4", commit: "abc1234" };
    assert.deepEqual(bottomButtons(report, { gate, commit: "abc1234" }), { main: { text: "🦉 Review", act: "gate-review" }, secondary: { text: "Skip", act: "gate-skip" } });
    assert.deepEqual(bottomButtons(report, { commit: "abc1234" }), { main: { text: "View diff", act: "open-diff" } });
    assert.deepEqual(bottomButtons(report, {}), {});
    const diff: Route = { view: "diff", id: "s", child: "api", commit: "abc1234" };
    assert.deepEqual(bottomButtons(diff, { fromReport: true }), { main: { text: "Back to report", act: "back" } });
    assert.deepEqual(bottomButtons(diff, { reportAt: T }), { main: { text: "Open report", act: "open-report" } });
    assert.deepEqual(bottomButtons(diff, { reportAt: T, gate }), { main: { text: "Open report", act: "open-report" }, secondary: { text: "🦉 Review", act: "gate-review" } });
    assert.deepEqual(bottomButtons({ view: "tabs", tab: "needs" }, {}), {});
  });

  it("fetch progress: queued → picked → building → ready, errors explained", () => {
    assert.deepEqual(["sending", "queued", "picked", "building"].map((status) => fetchProgress(status as never, "diff").text), ["Asking Pi…", "Asking Pi…", "Pi took it…", "Building the diff…"]);
    assert.deepEqual(fetchProgress("rejected", "diff", "checkout is gone: …/api"), { text: "checkout is gone: …/api", done: true, error: true, step: 3 });
    assert.deepEqual(fetchProgress("done", "report"), { text: "Ready", done: true, error: false, step: 3 });
    assert.equal(fetchProgress("building", "timeline").step, 2);
  });

  it("deep links: ?session&child&view=diff&commit, view=report&at, view=timeline", () => {
    assert.deepEqual(startRoutes("?session=s1&child=api&view=diff&commit=abc1234"), [
      { view: "tabs", tab: "sessions" }, { view: "session", id: "s1", seg: "children", auto: true }, { view: "child", id: "s1", child: "api" }, { view: "diff", id: "s1", child: "api", commit: "abc1234" },
    ]);
    assert.deepEqual(startRoutes(`?session=s1&child=api&view=report&at=${T}`).at(-1), { view: "report", id: "s1", child: "api", at: T });
    assert.deepEqual(startRoutes("?session=s1&child=api&view=timeline").at(-1), { view: "child", id: "s1", child: "api", seg: "timeline" });
    assert.deepEqual(startRoutes("?session=s1&child=api&view=diff&commit=HEAD~1").at(-1), { view: "child", id: "s1", child: "api" }, "a commit that isn't hex goes no further");
    assert.deepEqual(startRoutes("?session=s1&child=api").at(-1), { view: "child", id: "s1", child: "api" });
  });

  it("rv-44 3: only the report (or diff) of the gate's own commit offers its Review/Skip, bound to that gate's ref", () => {
    const gate = { key: "s:review-4", sessionId: "s", child: "api", commit: "79e94d4d522f00ecbe30d1a46bbd1c5d12227687", reportAt: T, action: { ref: "review-4", kind: "gate", allowText: false } } as NeedsCard;
    const cards = [gate, { ...gate, key: "s:review-9", child: "web", commit: "aaaa" } as NeedsCard];
    assert.equal(gateForView(cards, "s", { child: "api", commit: "79e94d4", at: T }), gate, "the held report itself");
    assert.equal(gateForView(cards, "s", { child: "api", commit: "0a1b2c3d", at: T - 60_000 }), undefined, "an older report of another commit");
    assert.equal(gateForView(cards, "s", { child: "api", commit: "79e94d4", at: T - 60_000 }), undefined, "an older report of the same commit: not the gate's report");
    assert.equal(gateForView(cards, "s", { child: "api", commit: "79e94d4" }), gate, "a diff of the gate's commit");
    assert.equal(gateForView(cards, "s", { child: "api" }), undefined, "no commit: nothing to bind");
    assert.equal(gateForView(cards, "other", { child: "api", commit: "79e94d4", at: T }), undefined);
    const old: Route = { view: "report", id: "s", child: "api", at: T - 60_000 };
    assert.deepEqual(bottomButtons(old, { commit: "0a1b2c3d" }), { main: { text: "View diff", act: "open-diff" } });
  });

  it("rv-44 5/9: artifacts: a failed download is an error to retry; a 404 fetches again once; expired ones are pruned and the cache is capped", async () => {
    let clock = 0;
    const store = new ArtifactStore({ now: () => clock, max: 3 });
    const artifact = { kind: "timeline", child: "api", items: [] } as TimelineArtifact;
    assert.equal(await store.download("k1", "timeline", async () => { throw new TypeError("network"); }), "failed");
    assert.match(store.error("k1")!, /Couldn't download it/);
    store.retry("k1");
    assert.equal(store.error("k1"), undefined);
    assert.equal(await store.download("k1", "timeline", async () => "gone"), "refetch", "the relay dropped it: ask Pi again");
    assert.equal(await store.download("k1", "timeline", async () => "gone"), "failed", "twice: say so");
    assert.match(store.error("k1")!, /no longer has it/);
    store.retry("k1");
    assert.equal(await store.download("k1", "timeline", async () => artifact), "ok");
    assert.equal(store.get("k1", "timeline"), artifact);
    clock += 61_000;
    assert.equal(store.get("k1", "timeline"), undefined, "a timeline after a minute");
    assert.equal(store.size, 0, "pruned, not just hidden");
    for (const key of ["a", "b", "c", "d"]) {
      clock += 1;
      await store.download(key, "diff", async () => ({ kind: "diff" } as DiffArtifact));
    }
    assert.equal(store.size, 3);
    assert.equal(store.get("a", "diff"), undefined, "the oldest went");
    assert.ok(store.get("d", "diff"));
    clock += 31 * 60_000;
    store.prune();
    assert.equal(store.size, 0);
  });
});
