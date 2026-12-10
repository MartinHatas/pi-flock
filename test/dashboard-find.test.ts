// DX-10 `/` filter and DX-11 `y` copy: flock-dashboard.ts and clipboard.ts.
import "./helpers.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import { CURSOR_MARKER } from "@earendil-works/pi-tui";
import { dashboardPlace, FlockDashboard, TABS, type DashboardPlace } from "../pi-extension/subagents/flock-dashboard.ts";
import { buildTimeline } from "../pi-extension/subagents/timeline.ts";
import { CLIPBOARD_CAP, clipboardCommand, copyText, osc52 } from "../pi-extension/subagents/clipboard.ts";
import type { FlockEvent } from "../pi-extension/subagents/events.ts";

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b_[^\x07]*\x07/g, "");
const [ESC, UP, DOWN, ENTER, PGDN, BACKSPACE] = ["\x1b", "\x1b[A", "\x1b[B", "\r", "\x1b[6~", "\x7f"];

const kid = (name: string, extra: any = {}) => ({ name, glyph: "●", identity: name, status: "working", cwd: `/r/${name}`, queued: [], questions: [], reminded: false, ...extra });
const event = (n: number, rest: Partial<FlockEvent> = {}): FlockEvent => ({ v: 1, ts: Date.parse("2026-12-10T07:00:00Z") + n * 60_000, kind: "info", level: "info", text: `event ${n}`, ...rest });
const longReport = Array.from({ length: 40 }, (_, i) => `report line ${i + 1}`).join("\n");
const goal = { objective: "Ship odds v2", criteria: ["tests pass", "docs"], status: "active", accepted: [true] };
const worktree = (branch: string) => ({ path: `/r/api/.worktrees/${branch.replace(/\W/g, "-")}`, branch, root: "/r/api", target: "main", merged: true, live: false });

/** api (1, intent "odds"), web (2, Reported, profile frontend), db (3, branch feat/DB-9, goal "migrate"); keyed 1…3 as in the panel. */
const data = (over: any = {}) => {
  const events = [
    event(1, { text: "api spawned", child: "api" }),
    event(2, { text: "web asks", child: "web", detail: "Which PORT should it use?" }),
    event(3, { text: "db pane gone", child: "db", level: "error" }),
    event(4, { kind: "report", child: "web", re: "wo-2", text: "web ◐ reported partial on order 2", detail: "full web report" }),
  ];
  return {
    name: "🦆 ● flock", title: "3 working", flockOn: true, autoSpawn: false, goal,
    children: [
      kid("api", { key: 1, intent: "odds endpoint" }),
      kid("web", { key: 2, agent: "frontend", report: { re: "wo-2", chip: "◐ partial", text: longReport } }),
      kid("db", { key: 3, branch: "feat/DB-9", goal: "Migrate the schema" }),
    ],
    timeline: (name: string) => buildTimeline({ name, entries: [], lastReport: name === "web" ? { re: "wo-2", status: "partial", chip: "partial", text: longReport } : undefined }),
    events: () => events,
    legend: () => ["legend line"],
    ...over,
  };
};

function open(view: any = data(), place: DashboardPlace = dashboardPlace(), deps: any = {}) {
  const picks: any[] = [];
  const copied: Array<string | undefined> = [];
  const dash = new FlockDashboard({ terminal: { rows: 40 }, requestRender() {} }, () => view, (pick) => picks.push(pick), place,
    { copy: (text: string | undefined) => (copied.push(text), text ? "copied" : "nothing to copy"), ...deps });
  dash.render(160);
  const keys = (...typed: string[]) => typed.forEach((key) => { for (const ch of key.startsWith("\x1b") ? [key] : [...key]) { dash.handleInput(ch); dash.render(160); } });
  return { dash, place, picks, copied, screen: (width = 160) => dash.render(width).map(strip), keys };
}

/** The child rows of the list (names), Home included. */
const rows = (screen: string[]) => screen.flatMap((line) => line.match(/^│ [› ] (?:\d› |   )?(?:● (\S+)|⌂ (Home))/)?.slice(1).filter(Boolean) ?? []);

describe("DX-10: / filter", () => {
  it("Children: / opens a filter line in place of the key bar; typing filters live; Enter keeps it (title /text) and gives the keys back", () => {
    const t = open();
    t.keys("/");
    let screen = t.screen();
    assert.match(screen.at(-2)!, /^│ \/ +│$/, "the filter line");
    assert.match(screen.at(-1)!, /^╰ type to filter · Enter keep · Esc clear ─/);
    t.keys("WE");
    screen = t.screen();
    assert.deepEqual(rows(screen), ["Home", "web"], "case-insensitive, live; Home stays");
    assert.match(screen[0], /\[Children \/WE\]/);
    // Keys go to the line while it is open: p types, it doesn't peek.
    t.keys(BACKSPACE, BACKSPACE, "db", ENTER);
    assert.deepEqual(t.picks, []);
    screen = t.screen();
    assert.deepEqual(rows(screen), ["Home", "db"]);
    assert.match(screen[0], /\[Children \/db\]/);
    assert.match(screen.join("\n"), /\/ filter {2}y copy/, "the key bar is back");
    t.keys(DOWN, "p");
    assert.deepEqual(t.picks, [{ action: "peek", name: "db" }]);
  });

  it("Children matches name, intent, profile, branch, order goal and last report text", () => {
    const cases: Array<[string, string[]]> = [["odds", ["api"]], ["FRONTEND", ["web"]], ["db-9", ["db"]], ["migrate", ["db"]], ["report line 33", ["web"]], ["zzz", []]];
    for (const [query, names] of cases) {
      const t = open(data(), dashboardPlace({ filters: new Map([["children", query]]) }));
      assert.deepEqual(rows(t.screen()), ["Home", ...names], query);
    }
    assert.match(open(data(), dashboardPlace({ filters: new Map([["children", "zzz"]]) })).screen().join("\n"), /│ +no match +│/);
  });

  it("Alt+N keeps its panel number: db stays 3›, Alt+1 still focuses api while the filter hides it", () => {
    const t = open(data(), dashboardPlace({ filters: new Map([["children", "db"]]) }));
    assert.ok(t.screen().some((line) => /^│ {3}3› ● db/.test(line)), "no renumbering");
    t.keys("\x1b1");
    assert.deepEqual(t.picks, [{ action: "focus", name: "api" }]);
  });

  it("a selected child the filter hides gives way to the first match; ↑↓ walk Home and the matches only", () => {
    const t = open(data(), dashboardPlace({ selected: "api" }));
    t.keys("/", "w", ENTER);
    assert.equal(t.place.selected, "web");
    t.keys(DOWN);
    assert.equal(t.place.selected, "web", "the last match");
    t.keys(UP);
    assert.equal(t.place.selected, "⌂");
  });

  it("Esc: in the line clears and closes it; on a tab with a kept filter it clears that first, before any other Esc", () => {
    const t = open(data(), dashboardPlace({ selected: "web" }));
    t.keys("/", "web", ESC);
    assert.equal(t.place.filters.size, 0);
    assert.doesNotMatch(t.screen()[0], /\//);
    // Kept, in the details: Esc clears it, then back to the list, then closes.
    t.keys("/", "web", ENTER, ENTER);
    assert.equal(t.place.focus, "detail");
    t.keys(ESC);
    assert.deepEqual([t.place.filters.size, t.place.focus, t.picks.length], [0, "detail", 0]);
    t.keys(ESC);
    assert.deepEqual([t.place.focus, t.picks.length], ["list", 0]);
    t.keys(ESC);
    assert.deepEqual(t.picks, [undefined]);
    // On another tab: Esc clears it, then goes back to Children.
    const f = open(data(), dashboardPlace({ tab: "feed" }));
    f.keys("/", "web", ENTER, ESC);
    assert.deepEqual([f.place.tab, f.place.filters.size], ["feed", 0]);
    f.keys(ESC);
    assert.equal(f.place.tab, "children");
    // / reopens on the kept text.
    const k = open(data(), dashboardPlace({ filters: new Map([["children", "we"]]) }));
    k.keys("/", "b", ENTER);
    assert.equal(k.place.filters.get("children"), "web");
  });

  it("each tab keeps its own filter in DashboardPlace: a reopening (DX-9) is filtered the same", () => {
    const place = dashboardPlace();
    const first = open(data(), place, { worktrees: () => [worktree("pi-intent/a"), worktree("feat/B-1")] });
    first.keys("/", "web", ENTER, "e", "/", "error", ENTER, "w", "/", "feat", ENTER, "m");
    assert.deepEqual([...place.filters], [["children", "web"], ["feed", "error"], ["worktrees", "feat"]]);
    const again = open(data(), place, { worktrees: () => [worktree("pi-intent/a"), worktree("feat/B-1")] });
    assert.match(again.screen()[0], /Children \/web Feed \/error \[Worktrees \/feat\]/);
    assert.match(again.screen().join("\n"), /Worktrees · 1 of 2/);
    again.keys("\t", "\t", "\t", "\t");
    assert.match(again.screen()[0], /\[Children \/web\]/);
    assert.deepEqual(rows(again.screen()), ["Home", "web"]);
  });

  it("Feed: the event's text and detail, with the child and kind filters", () => {
    const t = open(data(), dashboardPlace({ tab: "feed" }));
    const shown = () => t.screen().filter((line) => /\d\d:\d\d /.test(line)).map((line) => line.match(/\d\d:\d\d (.*?) +│$/)![1]);
    t.keys("/", "which");
    assert.deepEqual(shown(), ["web asks"], "the detail matches");
    t.keys(BACKSPACE, BACKSPACE, BACKSPACE, BACKSPACE, BACKSPACE, "web", ENTER);
    assert.deepEqual(shown(), ["web asks", "web ◐ reported partial on order 2"]);
    t.keys("k");
    assert.deepEqual(shown(), ["web ◐ reported partial on order 2"], "and kind: reports");
    t.keys("k", "k", "k", "k", "c", "c");
    assert.deepEqual(shown(), ["web asks", "web ◐ reported partial on order 2"], "and child: web");
    t.keys("c");
    assert.deepEqual(shown(), [], "child db: no event of db has web");
    assert.match(t.screen().join("\n"), /No events match the filters\./);
  });

  it("Worktrees: path and branch", () => {
    const list = [worktree("pi-intent/a"), worktree("feat/B-1"), { ...worktree("x"), path: "/elsewhere/special" }];
    for (const [query, count] of [["b-1", 1], ["SPECIAL", 1], [".worktrees", 2], ["nope", 0]] as const) {
      const t = open(data(), dashboardPlace({ tab: "worktrees", filters: new Map([["worktrees", query]]) }), { worktrees: () => list });
      const screen = t.screen(200).join("\n");
      assert.match(screen, new RegExp(`Worktrees · ${count} of 3`), query);
      if (!count) assert.match(screen, /No worktree matches the filter\./);
    }
  });

  it("Goal, Settings and Legend: / does nothing, without a notice", () => {
    for (const tab of ["goal", "settings", "legend"] as const) {
      const t = open(data(), dashboardPlace({ tab }));
      const before = t.screen();
      t.keys("/", "a");
      assert.equal(t.place.filters.size, 0, tab);
      assert.doesNotMatch(t.screen().join("\n"), /type to filter/, tab);
      assert.equal(t.screen().at(-1), before.at(-1), tab);
    }
  });

  it("the line shows the hardware cursor while the dashboard has the keyboard, and not when it stepped aside", () => {
    const t = open();
    t.keys("/", "w");
    assert.ok(t.dash.render(160).some((line) => line.includes(CURSOR_MARKER)));
    t.dash.focused = false;
    t.dash.focused = true;
    assert.ok(t.dash.render(160).some((line) => line.includes(CURSOR_MARKER)), "back");
  });
});

describe("DX-11: y copy", () => {
  it("Children list: the child's last report; Home: nothing", () => {
    const t = open(data(), dashboardPlace({ selected: "web" }));
    t.keys("y");
    assert.deepEqual(t.copied, [longReport]);
    assert.match(t.screen().at(-1)!, /^╰ copied ─/, "the notice");
    t.keys(UP, UP, "y");
    assert.deepEqual(t.copied.at(-1), undefined);
    assert.match(t.screen().at(-1)!, /^╰ nothing to copy ─/);
  });

  it("Children details: the timeline entry at the top of the view; Home's details: the selected event", () => {
    const t = open(data(), dashboardPlace({ selected: "web" }));
    t.keys(ENTER, "y");
    assert.equal(t.copied.at(-1), longReport, "the header on top: the first entry in view with text (the order has none)");
    t.keys(PGDN, "y");
    assert.equal(t.copied.at(-1), longReport, "scrolled into the report: all of it");
    // From the Feed's Enter: the details open at the report.
    const f = open(data(), dashboardPlace({ tab: "feed" }));
    f.keys(ENTER, "y");
    assert.equal(f.place.tab, "children");
    assert.equal(f.copied.at(-1), longReport);
    const h = open(data(), dashboardPlace({ selected: "⌂" }));
    h.keys(ENTER, UP, UP, "y");
    assert.equal(h.copied.at(-1), "Which PORT should it use?");
  });

  it("Feed: the selected event's detail, else its text; Worktrees: the path; Goal: objective and checks as markdown", () => {
    const f = open(data(), dashboardPlace({ tab: "feed" }));
    f.keys("y", UP, "y");
    assert.deepEqual(f.copied, ["full web report", "db pane gone"]);
    const w = open(data(), dashboardPlace({ tab: "worktrees" }), { worktrees: () => [worktree("pi-intent/a"), worktree("feat/B-1")] });
    w.keys(DOWN, "y");
    assert.deepEqual(w.copied, ["/r/api/.worktrees/feat-B-1"]);
    const g = open(data(), dashboardPlace({ tab: "goal" }));
    g.keys("y");
    assert.deepEqual(g.copied, ["Ship odds v2\n\n- [x] tests pass\n- [ ] docs"]);
    // Settings and Legend: y does nothing.
    for (const tab of ["settings", "legend"] as const) {
      const t = open(data(), dashboardPlace({ tab }));
      t.keys("y");
      assert.deepEqual(t.copied, [], tab);
    }
    assert.ok(TABS.length === 6);
  });

  it("the default copy writes OSC 52 to the terminal", () => {
    const writes: string[] = [];
    const dash = new FlockDashboard({ terminal: { rows: 40, write: (data: string) => writes.push(data) }, requestRender() {} }, () => data(), () => {}, dashboardPlace({ tab: "goal" }));
    const tmux = process.env.TMUX;
    const path = process.env.PATH;
    // No clipboard command: this test must not touch the developer's clipboard.
    process.env.PATH = "";
    delete process.env.TMUX;
    try {
      dash.render(160);
      dash.handleInput("y");
    } finally {
      process.env.PATH = path;
      if (tmux !== undefined) process.env.TMUX = tmux;
    }
    const markdown = "Ship odds v2\n\n- [x] tests pass\n- [ ] docs";
    assert.deepEqual(writes, [osc52(markdown, false)]);
    assert.match(dash.render(160).map(strip).at(-1)!, new RegExp(`^╰ copied ${markdown.length} B ─`));
  });
});

describe("DX-11: clipboard.ts", () => {
  it("OSC 52 bytes, and wrapped for tmux passthrough", () => {
    assert.equal(osc52("hé", false), "\x1b]52;c;aMOp\x07");
    assert.equal(osc52("hé", true), "\x1bPtmux;\x1b\x1b]52;c;aMOp\x07\x1b\\");
  });

  it("the command: pbcopy, else wl-copy under Wayland, else xclip; none when none is on PATH", () => {
    const has = (...names: string[]) => (command: string) => names.includes(command);
    assert.deepEqual(clipboardCommand({}, has("pbcopy", "xclip")), ["pbcopy"]);
    assert.deepEqual(clipboardCommand({ WAYLAND_DISPLAY: "wayland-0" }, has("wl-copy", "xclip")), ["wl-copy"]);
    assert.deepEqual(clipboardCommand({}, has("wl-copy", "xclip")), ["xclip", "-selection", "clipboard"], "X11: not wl-copy");
    assert.equal(clipboardCommand({ WAYLAND_DISPLAY: "w" }, has()), undefined);
  });

  it("copies through both, says how much, caps at 100 kB on a character boundary", () => {
    const writes: string[] = [];
    const runs: Array<[string[], string]> = [];
    const deps = { write: (data: string) => writes.push(data), env: { TMUX: "/tmp/tmux-1/default,1,0" }, onPath: (c: string) => c === "xclip", run: (command: string[], text: string) => runs.push([command, text]) };
    assert.equal(copyText("x".repeat(1234), deps), "copied 1.2 kB");
    assert.equal(writes[0], osc52("x".repeat(1234), true));
    assert.deepEqual(runs[0], [["xclip", "-selection", "clipboard"], "x".repeat(1234)]);
    assert.equal(copyText("abc", deps), "copied 3 B");
    // 99 999 ASCII bytes and a 2-byte é across the cap: the é is dropped, not split.
    const big = `${"a".repeat(CLIPBOARD_CAP - 1)}é and more`;
    assert.equal(copyText(big, deps), "copied first 100 kB");
    assert.equal(runs.at(-1)![1], "a".repeat(CLIPBOARD_CAP - 1));
    assert.equal(copyText("", deps), "nothing to copy");
    assert.equal(copyText(undefined, deps), "nothing to copy");
    assert.equal(runs.length, 3);
  });
});

describe("rv-21 fixes", () => {
  it("#1: a child key acts only on the child drawn as selected; when it would resolve to another (filtered out since the frame), it says so and repaints", () => {
    const view = data({ children: [kid("api", { key: 1, report: { re: "wo-1", chip: "✓ done", text: "e2e green" } }), kid("web", { key: 2, report: { re: "wo-2", chip: "✓ done", text: "e2e red" } })] });
    const t = open(view, dashboardPlace({ selected: "api", filters: new Map([["children", "e2e"]]) }));
    t.screen();
    // api's report changes before the next frame: it no longer matches, web would be the selection now.
    view.children[0] = { ...view.children[0], report: { re: "wo-3", chip: "✓ done", text: "shipped" } };
    for (const key of ["p", "y", "m", "c", "f"]) t.dash.handleInput(key);
    assert.deepEqual(t.picks, [], "nothing acts on web");
    assert.deepEqual(t.copied, [], "nor copies web's report");
    assert.match(t.screen().join("\n"), /api no longer matches the filter/);
    assert.deepEqual(rows(t.screen()), ["Home", "web"], "repainted on the match");
    t.keys("p");
    assert.deepEqual(t.picks, [{ action: "peek", name: "web" }], "once drawn, it is the selection");
  });

  it("#2: the Feed's Enter on a child the Children filter hides opens that child, the filter cleared; a filter that shows it stays", () => {
    const seen: string[] = [];
    for (const [query, kept] of [["api", false], ["we", true]] as const) {
      const t = open(data({ markSeen: (name: string) => seen.push(name) }), dashboardPlace({ tab: "feed", filters: new Map([["children", query]]) }));
      t.keys(ENTER);
      assert.equal(t.place.selected, "web", query);
      assert.equal(t.place.filters.has("children"), kept, query);
      assert.match(t.screen().join("\n"), /│ › 2› ● web/, query);
    }
    assert.deepEqual(seen, ["web", "web"]);
  });

  it("#4: y on a closed child's row copies its latest report from the timeline", () => {
    const view = data({
      children: [kid("old", { closed: true, report: { re: "wo-1", chip: "✓ done", text: "" } })],
      timeline: () => buildTimeline({ name: "old", entries: [], lastReport: { re: "wo-1", status: "done", chip: "done", text: "Status: done\nthe full old report" } }),
    });
    const t = open(view, dashboardPlace({ selected: "old" }));
    t.keys("y");
    assert.deepEqual(t.copied, ["Status: done\nthe full old report"]);
  });

  it("#5: the cap cuts on a UTF-8 boundary: a real U+FFFD ending exactly at the cap stays", () => {
    const runs: string[] = [];
    const deps = { write() {}, env: {}, onPath: () => true, run: (_: string[], text: string) => runs.push(text) };
    const exact = `${"a".repeat(CLIPBOARD_CAP - 3)}\uFFFD`;
    assert.equal(Buffer.byteLength(exact), CLIPBOARD_CAP);
    assert.equal(copyText(`${exact}b`, deps), "copied first 100 kB");
    assert.equal(runs[0], exact);
  });

  it("#3: a clipboard helper that never reads its input is killed after the timeout: Pi can exit, no error is thrown", () => {
    const script = `import { pipeTo } from ${JSON.stringify(new URL("../pi-extension/subagents/clipboard.ts", import.meta.url).pathname)};
      pipeTo(["sleep", "30"], "x".repeat(1_000_000), 300);`;
    const started = Date.now();
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr.replace(/.*ExperimentalWarning.*\n|.*--trace-warnings.*\n/g, ""), "");
    assert.ok(Date.now() - started < 5000, `exited after ${Date.now() - started} ms`);
  });
});
