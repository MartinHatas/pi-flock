// DX-2 Feed and DX-3 unread state: the dashboard's `e` view of the flock event log, its filters, Enter, the 500 cap,
// and the unread marks (list `•`, timeline `── new ──`, header `• N new`) with the seen rule and its persistence.
import "./helpers.ts";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { FlockDashboard, SEEN_MS, type DashboardChild, type DashboardView } from "../pi-extension/subagents/flock-dashboard.ts";
import { FEED_PAGE } from "../pi-extension/subagents/feed.ts";
import { buildTimeline, clock } from "../pi-extension/subagents/timeline.ts";
import { dashboardView, panelHeader } from "../pi-extension/subagents/panel.ts";
import { flockEvents, hasUnread, lastSeen, loadEvents, markSeen, recordEvent, unreadChildren, type FlockEvent } from "../pi-extension/subagents/events.ts";
import { live } from "../pi-extension/subagents/state.ts";

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
const BOLD = "\x1b[1m";
const T0 = Date.parse("2026-12-10T07:00:00Z");
const ms = (minutes: number) => T0 + minutes * 60_000;
const at = (minutes: number) => new Date(ms(minutes)).toISOString();
const DOWN = "\x1b[B";
const UP = "\x1b[A";
const HOME = "\x1b[H";
const ESC = "\x1b";

const event = (minutes: number, rest: Partial<FlockEvent> & Pick<FlockEvent, "kind" | "text">): FlockEvent => ({ v: 1, ts: ms(minutes), level: "info", ...rest });
const EVENTS: FlockEvent[] = [
  event(1, { kind: "order", child: "api", re: "wo-1", text: "api ← lead: spawned with order 1 · Goal: ship the odds endpoint" }),
  event(5, { kind: "question", level: "warn", child: "web", re: "q-1", text: "web ? asks YOU question 1: Which port?", detail: "Which port?" }),
  event(9, { kind: "report", child: "api", re: "wo-1", text: "api ✓ reported done on order 1 · feat/x@abc1234", detail: "Status: done\nChanges: x" }),
  event(12, { kind: "status", level: "warn", text: "⏰ Reminder: \"web\" has waited 12m for an answer", detail: "Reminder: \"web\" has waited 12m for an answer (re wo-2).\nSecond line" }),
  event(15, { kind: "error", level: "error", child: "db", text: "db ✗ pane gone", detail: "Sub-agent \"db\" error: pane gone" }),
  event(16, { kind: "review", level: "warn", child: "api", re: "rv-1", text: "api ◆ review rv-1 on order 1 @abc1234: BLOCK · 1 P0 · 0 P1" }),
];

/** api's timeline: order 1 sent at 1, reported at 9, reviewed (rv-1) at 16. */
const apiTimeline = () => buildTimeline({
  name: "api",
  entries: [
    { type: "message", timestamp: at(1), message: { role: "assistant", content: [{ type: "toolCall", id: "c1", arguments: { task: "Goal: ship the odds endpoint" } }] } },
    { type: "message", timestamp: at(1), message: { role: "toolResult", toolName: "subagent", toolCallId: "c1", details: { name: "api", messageId: "wo-1" } } },
    { type: "custom_message", timestamp: at(9), customType: "subagent_report", content: 'Sub-agent "api" reports on wo-1:\n\nStatus: done\nChanges: x', details: { name: "api", re: "wo-1", fields: { status: "done", branch: "feat/x", commit: "abc1234" } } },
    { type: "custom_message", timestamp: at(16), customType: "subagent_review", content: "Review rv-1 of api wo-1 @abc1234: BLOCK · 1 P0 · 0 P1", details: { name: "review-api", review: { id: "rv-1", child: "api" } } },
  ],
});

function setup(opts: { events?: FlockEvent[]; seen?: Record<string, number>; since?: number; rows?: number } = {}) {
  const events = [...(opts.events ?? EVENTS)];
  const seen = new Map(Object.entries(opts.seen ?? {}));
  const marked: string[] = [];
  const child = (name: string, extra: Partial<DashboardChild> = {}): DashboardChild => ({ name, glyph: "●", identity: name, status: "working", queued: [], questions: [], reminded: false, ...extra });
  const view = (): DashboardView => ({
    title: "🦆 ● flock", flockOn: true, autoSpawn: false, stamp: "leaf-1",
    children: ["api", "web", "db"].map((name) => child(name, { unread: events.some((e) => e.child === name && e.ts > (seen.get(name) ?? 0)) })),
    timeline: (name) => (name === "api" ? apiTimeline() : undefined),
    events: () => events,
    eventsSince: opts.since,
    seen: (name) => seen.get(name),
    markSeen: (name) => { marked.push(name); seen.set(name, Date.now()); },
  });
  const picks: unknown[] = [];
  const dash = new FlockDashboard({ terminal: { rows: opts.rows ?? 40 }, requestRender() {} }, view, (pick) => picks.push(pick), "web");
  return { dash, events, seen, marked, picks, screen: (width = 120) => dash.render(width).map(strip), raw: (width = 120) => dash.render(width) };
}
/** The feed's body rows, frame and padding gone. */
const feedRows = (lines: string[]) => {
  const top = lines.findIndex((line) => line.startsWith("├─ Feed"));
  const bottom = lines.findIndex((line, i) => i > top && line.startsWith("├──"));
  return lines.slice(top + 1, bottom).map((line) => line.slice(1, -1).trimEnd()).filter(Boolean);
};

beforeEach(() => loadEvents([]));

describe("Feed (DX-2)", () => {
  it("`e` opens it: every child's events, oldest first, the newest selected at the bottom, `HH:MM text`, level colours; e/Esc back", () => {
    const t = setup({ since: ms(0) });
    t.screen();
    t.dash.handleInput("e");
    const lines = t.screen();
    assert.match(lines.find((line) => line.startsWith("├─ Feed"))!, /^├─ Feed · all children · all kinds ─+┤$/);
    assert.deepEqual(feedRows(lines), [
      ` (events before ${new Date(ms(0)).getFullYear()}-12-10 ${clock(ms(0))} are in each child's timeline)`,
      `   ${clock(ms(1))} api ← lead: spawned with order 1 · Goal: ship the odds endpoint`,
      `   ${clock(ms(5))} web ? asks YOU question 1: Which port?`,
      `   ${clock(ms(9))} api ✓ reported done on order 1 · feat/x@abc1234`,
      `   ${clock(ms(12))} ⏰ Reminder: "web" has waited 12m for an answer`,
      `   ${clock(ms(15))} db ✗ pane gone`,
      ` › ${clock(ms(16))} api ◆ review rv-1 on order 1 @abc1234: BLOCK · 1 P0 · 0 P1`,
    ]);
    assert.match(lines.at(-1)!, /^╰ ↑↓ select · Enter open · c child: all · k kind: all · PgUp\/Dn Home\/End · e\/Esc back ─*╯$/);
    assert.ok(lines.some((line) => /c child: all {2}k kind: all {2}Enter open {2}e back {2}Esc back/.test(line)), "its key bar");
    const raw = t.raw().join("\n");
    assert.ok(raw.includes("\x1b[38;5;203mdb ✗ pane gone"), "errors red");
    assert.ok(raw.includes("\x1b[38;5;214mweb ? asks YOU"), "warnings amber");
    t.dash.handleInput("e");
    assert.ok(t.screen().some((line) => line.startsWith("├─ Children")), "e: back to the children");
    t.dash.handleInput("e");
    t.dash.handleInput(ESC);
    assert.ok(t.screen().some((line) => line.startsWith("├─ Children")), "Esc: back, the dashboard stays");
    assert.deepEqual(t.picks, []);
  });

  it("`c` cycles all → each child with events → all; `k` cycles all / reports / questions / reviews / errors", () => {
    const t = setup();
    t.dash.handleInput("e");
    const texts = () => feedRows(t.screen()).map((row) => row.slice(9));
    t.dash.handleInput("c");
    assert.match(t.screen().find((line) => line.startsWith("├─ Feed"))!, /Feed · api · all kinds/);
    assert.deepEqual(texts(), ["api ← lead: spawned with order 1 · Goal: ship the odds endpoint", "api ✓ reported done on order 1 · feat/x@abc1234", "api ◆ review rv-1 on order 1 @abc1234: BLOCK · 1 P0 · 0 P1"]);
    t.dash.handleInput("c");
    assert.deepEqual(texts(), ["web ? asks YOU question 1: Which port?"]);
    t.dash.handleInput("c");
    assert.deepEqual(texts(), ["db ✗ pane gone"]);
    t.dash.handleInput("c");
    assert.equal(texts().length, 6, "all again");
    const kinds: Record<string, string[]> = {};
    for (const kind of ["reports", "questions", "reviews", "errors", "all"]) {
      t.dash.handleInput("k");
      kinds[kind] = texts();
    }
    assert.deepEqual(kinds.reports, ["api ✓ reported done on order 1 · feat/x@abc1234"]);
    assert.deepEqual(kinds.questions, ["web ? asks YOU question 1: Which port?"]);
    assert.deepEqual(kinds.reviews, ["api ◆ review rv-1 on order 1 @abc1234: BLOCK · 1 P0 · 0 P1"]);
    assert.deepEqual(kinds.errors, ["db ✗ pane gone"]);
    assert.equal(kinds.all.length, 6);
    t.dash.handleInput("c");
    t.dash.handleInput("k");
    t.dash.handleInput("k");
    assert.deepEqual(feedRows(t.screen()).map((row) => row.trim()), ["No events match the filters."], "api has no questions");
  });

  it("Enter on an event of a child with an id: that child's timeline at its entry, in the details, marked seen", () => {
    const t = setup({ rows: 18 }); // the timeline scrolls
    t.dash.handleInput("e");
    for (let i = 0; i < 3; i++) t.dash.handleInput(UP); // api's report
    t.dash.handleInput("\r");
    const lines = t.screen();
    assert.ok(lines.some((line) => line.startsWith("├─ Children")), "the feed closed");
    assert.match(lines.at(-1)!, /^╰ ↑↓ scroll · PgUp\/Dn page/, "focus in the details");
    assert.ok(lines.some((line) => /│ › ● +api/.test(line)), "api selected");
    const body = lines.filter((line) => line.startsWith("│") && line.includes("│ ")).map((line) => line.split("│")[2] ?? "");
    assert.match(body.find((line) => line.trim())!, /✓ \S+ report done · feat\/x@abc1234/, "scrolled to the report entry");
    assert.deepEqual(t.marked, ["api"]);
  });

  it("Enter on an event without a child or id expands its full text inline; Enter again folds it", () => {
    const t = setup();
    t.dash.handleInput("e");
    t.dash.handleInput(UP);
    t.dash.handleInput(UP); // the status line: no child
    t.dash.handleInput("\r");
    let rows = feedRows(t.screen());
    const at = rows.findIndex((row) => row.includes("⏰"));
    assert.deepEqual(rows.slice(at + 1, at + 3).map((row) => row.trim()), ['Reminder: "web" has waited 12m for an answer (re wo-2).', "Second line"]);
    t.dash.handleInput("\r");
    rows = feedRows(t.screen());
    assert.doesNotMatch(rows.join("\n"), /Second line/);
    // An error of a child, no id: inline too.
    t.dash.handleInput(DOWN);
    t.dash.handleInput("\r");
    assert.match(feedRows(t.screen()).join("\n"), /db ✗ pane gone\n +Sub-agent "db" error: pane gone/);
    assert.ok(t.screen().some((line) => line.startsWith("├─ Feed")), "still in the feed");
  });

  it(`renders at most the last ${FEED_PAGE} events; moving above them loads ${FEED_PAGE} more`, () => {
    const events = Array.from({ length: 1200 }, (_, i) => event(i, { kind: "status", text: `status ${i}` }));
    const t = setup({ events, since: ms(-1) });
    t.dash.handleInput("e");
    let rows = feedRows(t.screen());
    assert.match(rows.at(-1)!, /› .+ status 1199$/);
    t.dash.handleInput(HOME);
    rows = feedRows(t.screen());
    assert.equal(rows[0].trim(), "↑ 700 older events: move up to load");
    assert.match(rows[1], /› .+ status 700$/, "the oldest rendered one");
    t.dash.handleInput(UP);
    rows = feedRows(t.screen());
    assert.match(rows.find((row) => row.includes("›"))!, /status 699$/);
    t.dash.handleInput(HOME);
    assert.equal(feedRows(t.screen())[0].trim(), "↑ 200 older events: move up to load");
    t.dash.handleInput(UP);
    t.dash.handleInput(HOME);
    rows = feedRows(t.screen());
    assert.match(rows[0], /events before .* are in each child's timeline/, "all loaded");
    assert.match(rows[1], /› .+ status 0$/);
  });
});

describe("unread (DX-3)", () => {
  it("list: `•` before a child with unseen events; feed: unseen events bold; timeline: `── new ──` before the first unseen entry", () => {
    const t = setup({ seen: { api: ms(10), web: ms(30), db: ms(30) } });
    t.dash.handleInput("e");
    const raw = t.raw();
    const line = (text: string) => raw.find((row) => strip(row).includes(text))!;
    assert.ok(line("api ◆ review rv-1").includes(`${BOLD}\x1b[38;5;214mapi ◆ review`), "unseen: bold");
    assert.ok(!line("api ✓ reported done").includes(BOLD), "seen: not bold");
    assert.ok(!line("web ? asks YOU").includes(BOLD));
    t.dash.handleInput(ESC);
    const list = t.screen();
    assert.ok(list.some((row) => /│ +● • api +│/.test(row)), list.join("\n"));
    assert.ok(list.some((row) => /│ › ● {3}web +│/.test(row)), "web: seen, lined up under the marks");
    t.dash.handleInput(UP); // api
    const details = t.screen().map((row) => row.split("│")[2] ?? "");
    const report = details.findIndex((row) => /✓ \S+ report done/.test(row));
    const rule = details.findIndex((row) => / ── new ─+/.test(row));
    const review = details.findIndex((row) => /◆ \S+ rv-1/.test(row));
    assert.ok(report > 0 && report < rule && rule < review, `rule between the seen report and the unseen review:\n${details.join("\n")}`);
  });

  it("no rule when nothing before it was seen, nor when nothing is new", () => {
    for (const seen of [{}, { api: ms(60) }]) {
      const t = setup({ seen });
      t.dash.handleInput(UP);
      t.dash.handleInput(UP);
      assert.doesNotMatch(t.screen().join("\n"), /── new/);
    }
  });

  it(`seen: details in focus for ${SEEN_MS} ms, not less; Enter from the feed at once`, () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const t = setup();
      t.screen();
      t.dash.handleInput("\r"); // web's details
      t.screen();
      mock.timers.tick(SEEN_MS - 1);
      assert.deepEqual(t.marked, []);
      t.dash.handleInput(ESC); // back to the list first: not seen
      t.screen();
      mock.timers.tick(10);
      assert.deepEqual(t.marked, []);
      t.dash.handleInput("\r");
      t.screen();
      mock.timers.tick(SEEN_MS);
      assert.deepEqual(t.marked, ["web"]);
      // Closing the dashboard early marks nothing.
      t.dash.handleInput(ESC);
      t.dash.handleInput(DOWN); // db
      t.dash.handleInput("\r");
      t.screen();
      t.dash.handleInput(ESC);
      t.dash.handleInput(ESC);
      mock.timers.tick(SEEN_MS);
      assert.deepEqual(t.marked, ["web"]);
    } finally {
      mock.timers.reset();
    }
  });

  it("lastSeen persists in `flock_seen` entries: /reload restores it, and the unread marks with it", () => {
    const entries: any[] = [];
    live.pi = { appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }) } as any;
    recordEvent({ ts: ms(1), kind: "report", level: "info", child: "api", re: "wo-1", text: "api ✓ reported done on order 1" });
    recordEvent({ ts: ms(2), kind: "question", level: "warn", child: "web", re: "q-1", text: "web ? asks YOU question 1" });
    assert.deepEqual(unreadChildren(), ["api", "web"]);
    markSeen("api", ms(5));
    markSeen("api", ms(3)); // older: ignored
    assert.deepEqual([hasUnread("api"), hasUnread("web")], [false, true]);
    loadEvents([]);
    assert.deepEqual([flockEvents().length, lastSeen("api"), unreadChildren()], [0, undefined, []]);
    loadEvents(entries);
    assert.deepEqual([flockEvents().length, lastSeen("api"), unreadChildren()], [2, ms(5), ["web"]]);
    assert.deepEqual(entries.filter((entry) => entry.customType === "flock_seen").map((entry) => entry.data), [{ v: 1, child: "api", ts: ms(5) }]);
  });

  it("header: `• N new` (children with unread events) in the panel and the dashboard title; dropped before the switches", () => {
    live.pi = { appendEntry() {} } as any;
    const panel = { flockOn: true, autoSpawn: false, reviewMode: "ask" };
    assert.doesNotMatch(strip(panelHeader(["working"], 120, ms(0), panel)), /new/);
    recordEvent({ kind: "report", level: "info", child: "api", text: "api ✓ reported done" });
    recordEvent({ kind: "report", level: "info", child: "web", text: "web ✓ reported done" });
    assert.match(strip(panelHeader(["working", "working"], 120, ms(0), panel)), /^╭ .*● flock · 2 working · • 2 new ─+ ○ autospawn \| ○ autoclose \| review ask ╮$/);
    assert.match(strip(dashboardView([], panel as any, new Map(), []).title), /• 2 new$/);
    // Narrow: the counts shorten first, then `• N new` goes; the switches stay.
    const narrow = strip(panelHeader(["working", "working"], 52, ms(0), panel));
    assert.doesNotMatch(narrow, /new/, narrow);
    assert.match(narrow, /○ autospawn \| ○ autoclose \| review ask ╮$/);
    markSeen("api");
    markSeen("web");
    assert.doesNotMatch(strip(panelHeader(["working"], 120, Date.now(), panel)), /new/);
  });
});

describe("performance", () => {
  let restore = () => {};
  afterEach(() => restore());

  it("no session parsing per frame: the feed and the unread marks read the in-memory index", () => {
    let reads = 0;
    const saved = live.ctx;
    live.ctx = { sessionManager: { getBranch: () => (reads++, []), getEntries: () => (reads++, []), getLeafId: () => "leaf-1" } } as any;
    live.pi = { appendEntry() {} } as any;
    restore = () => { live.ctx = saved; };
    for (let i = 0; i < 2000; i++) recordEvent({ kind: "status", level: "info", child: i % 2 ? "api" : "web", text: `status ${i}` });
    const panel = { flockOn: true, autoSpawn: false };
    const dash = new FlockDashboard({ terminal: { rows: 40 }, requestRender() {} }, () => dashboardView([], panel, new Map(), []), () => {});
    dash.handleInput("e");
    const index = flockEvents();
    for (let frame = 0; frame < 50; frame++) {
      dash.render(120);
      panelHeader(["working"], 120, Date.now(), panel);
    }
    dash.handleInput("c");
    dash.handleInput("k");
    for (let frame = 0; frame < 50; frame++) dash.render(120);
    assert.equal(reads, 0, "no getBranch/getEntries");
    assert.equal(flockEvents(), index, "the same index, not rebuilt");
  });
});
