// QO-1 "Quack Ops": flair.ts and the emoji it puts in the panel, dashboard, feed, chips and cards. The rest of the suite
// runs with emoji off (helpers.ts): those tests are the off snapshots; here they are on.
import "./helpers.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { emojiOn, eventQuip, flair, QUACK, QUIPS, setEmoji, TAB_EMOJI } from "../pi-extension/subagents/flair.ts";
import { renderFlockPanelLines, legendLines, widgetGlyph } from "../pi-extension/subagents/panel.ts";
import { PALETTE, REPORTED_PALETTE, REVIEW_CAP_TEXT, REVIEW_PALETTE, reviewGlyph, switchDot } from "../pi-extension/subagents/palette.ts";
import { goalBadges } from "../pi-extension/subagents/goal.ts";
import { dashboardPlace, FlockDashboard, HOME, TABS } from "../pi-extension/subagents/flock-dashboard.ts";
import { FlockSettings } from "../pi-extension/subagents/flock-settings.ts";
import { eventLine } from "../pi-extension/subagents/feed.ts";
import { flockEvents, loadEvents, messageEvent, recordEvent, sendEvent, type FlockEvent } from "../pi-extension/subagents/events.ts";
import { compactMessageLine } from "../pi-extension/subagents/renderers.ts";
import { nextStep, reviewCard } from "../pi-extension/subagents/child-phase.ts";
import { buildTimeline } from "../pi-extension/subagents/timeline.ts";
import { runningSubagents, statusConfig } from "../pi-extension/subagents/state.ts";
import { FLOCK_DEFAULTS } from "../pi-extension/subagents/status.ts";

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
const SOURCES = join(import.meta.dirname, "..", "pi-extension", "subagents");
/** Symbols from before QO-1 drawn as one-column text (Emoji_Presentation=No, never with VS16); no emoji is added like them. */
const TEXT_GLYPHS = new Set(["⚠", "⚙", "✎", "↪", "✉"]);
const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text };

/** QO-2: the structure's emoji: state, step and review glyphs, the review cap, the switches' dots, the goal badges, stalled and launching. */
const structure = () => [
  ...[PALETTE, REPORTED_PALETTE, REVIEW_PALETTE].flatMap((palette) => Object.values(palette).flatMap((swatch: { emoji?: string }) => (swatch.emoji ? [swatch.emoji] : []))),
  reviewGlyph({ phase: "skipped", text: REVIEW_CAP_TEXT }), strip(switchDot(true)), strip(switchDot(false)),
  ...Object.values(goalBadges).map((badge) => badge.emoji.split(" ")[0]), widgetGlyph("stalled", 0, true), widgetGlyph("starting", 0, true),
];
/** Every string the catalog holds. */
const catalog = () => [...Object.values(QUACK), ...Object.values(QUIPS), ...Object.values(TAB_EMOJI), ...structure()];

/** Why `text` has an emoji a terminal may draw at the wrong width, or undefined. */
function unsafe(text: string, allowText = false): string | undefined {
  if (/\uFE0F|\uFE0E/u.test(text)) return "a variation selector";
  if (/\u200D/u.test(text)) return "a ZWJ sequence";
  if (/[\u{1F3FB}-\u{1F3FF}]/u.test(text)) return "a skin tone";
  if (/[\u{1F1E6}-\u{1F1FF}]/u.test(text)) return "a flag";
  for (const [char] of text.matchAll(/\p{Extended_Pictographic}/gu)) {
    if (allowText && TEXT_GLYPHS.has(char)) continue;
    if (!/^\p{Emoji_Presentation}$/u.test(char)) return `${char} (U+${char.codePointAt(0)!.toString(16).toUpperCase()}) is not Emoji_Presentation`;
    if (visibleWidth(char) !== 2) return `${char} is ${visibleWidth(char)} columns wide in pi-tui`;
  }
}

beforeEach(() => setEmoji(true));
afterEach(() => setEmoji(false));

describe("QO-1: emoji safety", () => {
  it("every emoji in the catalog is one Emoji_Presentation code point, 2 columns, no VS16, ZWJ, skin tone or flag", () => {
    for (const text of catalog()) assert.equal(unsafe(text), undefined, text);
    for (const emoji of [...Object.values(QUACK), ...Object.values(TAB_EMOJI), ...structure()]) assert.equal([...emoji].length, 1, emoji);
    assert.equal(structure().length, 27, "QO-2: 19 swatches (working keeps its spinner), the cap, two dots, three badges, stalled and launching");
    // The checks themselves: these must fail.
    for (const bad of ["⚙️", "🗣️", "❤️", "✔️", "☕️", "🅿️", "🗺", "👍🏽", "🇨🇿", "👨‍💻"]) assert.ok(unsafe(bad), bad);
  });

  it("every UI source file: no VS16 or ZWJ anywhere, and every pictograph is presentation-safe or a known text glyph", () => {
    const files = readdirSync(SOURCES).filter((file) => file.endsWith(".ts"));
    assert.ok(files.includes("flair.ts") && files.length > 30);
    for (const file of files) assert.equal(unsafe(readFileSync(join(SOURCES, file), "utf8"), true), undefined, file);
    for (const glyph of TEXT_GLYPHS) assert.equal(visibleWidth(glyph), 1, glyph);
  });
});

describe("QO-1: the switch", () => {
  it("is on by default (FLOCK_DEFAULTS, the module); flair and quips are empty or the plain text when off", () => {
    assert.equal(FLOCK_DEFAULTS.emoji, "on");
    assert.equal(flair("🦆 on", "plain"), "🦆 on");
    setEmoji(false);
    assert.equal(emojiOn(), false);
    assert.equal(flair("🦆 on", "plain"), "plain");
    assert.equal(eventQuip({ kind: "close", level: "info", text: "api ○ closed by you" }), "");
  });

  it("a new session takes config.json flock.defaults.emoji (on unless it says off)", async () => {
    const { createMockExtensionApi } = await import("./helpers.ts");
    const subagents = await import("../pi-extension/subagents/index.ts");
    const boot = () => {
      const pi = createMockExtensionApi();
      pi.api.getActiveTools = () => [];
      pi.api.setActiveTools = () => {};
      (subagents as any).default(pi.api);
      pi.fire("session_start", { type: "session_start", reason: "new" }, { hasUI: true, ui: { notify() {}, setWidget() {}, setStatus() {} }, sessionManager: { getBranch: () => [], getEntries: () => [], getSessionId: () => "s-1" } });
    };
    const saved = statusConfig.flockDefaults.emoji;
    try {
      setEmoji(false);
      statusConfig.flockDefaults.emoji = "on";
      boot();
      assert.equal(emojiOn(), true);
      statusConfig.flockDefaults.emoji = "off";
      boot();
      assert.equal(emojiOn(), false);
    } finally {
      statusConfig.flockDefaults.emoji = saved;
    }
  });
});

const ev = (kind: FlockEvent["kind"], text: string, rest: Partial<FlockEvent> = {}): FlockEvent => ({ v: 1, ts: 1, kind, level: "info", child: "api", text, ...rest });

describe("QO-1: event quips (display only)", () => {
  it("one quip per event: review started, OK, BLOCK, failed; result exit 0; DNS, timeout, scrambled; review cap; close", () => {
    assert.equal(eventQuip(ev("review", "api ◆ you started review rv-2 on order 3")), ` · ${QUIPS.reading}`);
    assert.equal(eventQuip(ev("gate", "api ◇ lead started review rv-2 @abc1234")), ` · ${QUIPS.reading}`);
    assert.equal(eventQuip(ev("review", "api ◆ review rv-2 on order 3 @abc: OK · by gpt-5")), " · LGTM: looks good to mallard 🦆");
    assert.equal(eventQuip(ev("review", "api ◆ review rv-2 on order 3 @abc: BLOCK · 1 P0 · by gpt-5", { level: "warn" })), " · 🦆 rubber duck says no");
    assert.equal(eventQuip(ev("review", "api ◆ review rv-2 failed", { level: "error" })), " · 🍳 scrambled");
    assert.equal(eventQuip(ev("result", "api ✓ finished: done")), " · exit 0 🫡");
    assert.equal(eventQuip(ev("error", "api ✗ subagent failed: getaddrinfo ENOTFOUND api.example", { level: "error" })), " · 📡 DNS said no");
    assert.equal(eventQuip(ev("report", "api ✗ reported failed on order 1", { level: "error", detail: "model error: Request timed out. (7 attempts)" })), " · ⌛ the model went for coffee");
    assert.equal(eventQuip(ev("error", "api ✗ exited with code 1", { level: "error" })), " · 🍳 scrambled");
    assert.equal(eventQuip(ev("report", "api ✓ reported done on order 4", { detail: "Status: done\n\nReview cap reached (1/1 rounds): merge on green tests; …" })), " · 🧢 cap reached: no more ducks were harmed");
    assert.equal(eventQuip(ev("close", "api ○ closed by you")), " · 🪶 left the flock");
    assert.equal(eventQuip(ev("report", "api ✓ reported done on order 1")), "");
    assert.equal(eventQuip(ev("question", "api ? asks YOU q-1: why?")), "");
  });

  it("the 42nd report of the log, and an order right after a blocking review (the fix): only with the log", () => {
    const log = Array.from({ length: 50 }, (_, i) => ev("report", `api ✓ reported done on order ${i + 1}`, { ts: i }));
    assert.equal(eventQuip(log[41], log), ` · ${QUIPS.so42}`);
    assert.equal(eventQuip(log[40], log), "");
    assert.equal(eventQuip(log[41]), "", "no log, no count");
    const block = ev("review", "api ◆ review rv-1 on order 1 @abc: BLOCK · 1 P0 · by m", { level: "warn", ts: 2 });
    const fix = ev("order", "api ← lead: order 2 · Fix rv-1 findings", { ts: 3 });
    const other = ev("order", "web ← lead: order 1 · x", { child: "web", ts: 4 });
    const later = ev("order", "api ← lead: order 3 · more", { ts: 6 });
    const events = [ev("report", "api ✓ reported done on order 1", { ts: 1 }), block, fix, other, ev("report", "api ✓ reported done on order 2", { ts: 5 }), later];
    assert.equal(eventQuip(fix, events), ` · ${QUIPS.patching}`);
    assert.equal(eventQuip(other, events), "", "another child's order");
    assert.equal(eventQuip(later, events), "", "a report came in between");
  });

  it("the stored event keeps its plain text: the quip is drawn by the Feed line and the compact chip only", () => {
    loadEvents([]);
    const review = { customType: "subagent_review", content: "Review rv-2 of api wo-3 @abc1234: BLOCK · 1 P0 · 2 P1 · by github-copilot/gpt-6.2-sol", details: { review: { child: "api", id: "rv-2", verdict: "BLOCK", p0: 1, p1: 2, model: "github-copilot/gpt-6.2-sol" } } };
    recordEvent(messageEvent(review)!);
    const stored = flockEvents().at(-1)!;
    assert.equal(stored.text, "api ◆ review rv-2 on order 3 @abc1234: BLOCK · 1 P0 · 2 P1 · by gpt-6.2-sol");
    assert.match(strip(eventLine({ seen: () => Infinity, events: flockEvents }, stored)), /BLOCK · 1 P0 · 2 P1 · by gpt-6\.2-sol · 🦆 rubber duck says no$/);
    loadEvents([]);
  });
});

describe("QO-1: BLOCK → fixing → LGTM chips in the lead's transcript", () => {
  it("each chip ends in its quip; a narrow line cuts the quip first and keeps · /fl", () => {
    loadEvents([]);
    const verdict = (id: string, verdict: string, counts: string, extra: object) => ({ customType: "subagent_review", content: `Review ${id} of api wo-3 @abc1234: ${verdict}${counts} · by github-copilot/gpt-6.2-sol`, details: { review: { child: "api", id, verdict, model: "github-copilot/gpt-6.2-sol", ...extra } } });
    const chip = (message: any, width = 200) => strip(compactMessageLine(message.customType, message, theme, width)!);
    const block = verdict("rv-2", "BLOCK", " · 1 P0 · 2 P1", { p0: 1, p1: 2 });
    recordEvent(messageEvent(block)!);
    const order = { customType: "flock_user_message", content: "x", details: { name: "api", kind: "order", id: "wo-4", text: "Fix rv-2 findings" } };
    recordEvent(sendEvent("you", "api", "order", "wo-4", undefined, "Fix rv-2 findings"));
    const ok = verdict("rv-3", "OK", "", {});
    recordEvent(messageEvent(ok)!);
    const chips = [chip(block), chip(order), chip(ok)];
    assert.deepEqual(chips, [
      "api ◆ review rv-2 on order 3 @abc1234: BLOCK · 1 P0 · 2 P1 · by gpt-6.2-sol · 🦆 rubber duck says no · /fl",
      "api ← you: order 4 · Fix rv-2 findings · 🩹 patching · /fl",
      "api ◆ review rv-3 on order 3 @abc1234: OK · by gpt-6.2-sol · LGTM: looks good to mallard 🦆 · /fl",
    ]);
    for (const width of [20, 40, 60, 80, 120]) for (const message of [block, order, ok]) assert.ok(visibleWidth(compactMessageLine(message.customType, message, theme, width)!) <= width, `${width}`);
    const narrow = chip(block, 70);
    assert.ok(narrow.includes("BLOCK") && !narrow.includes("rubber") && narrow.endsWith("… · /fl"), narrow);
    setEmoji(false);
    assert.equal(chip(block), "api ◆ review rv-2 on order 3 @abc1234: BLOCK · 1 P0 · 2 P1 · by gpt-6.2-sol · /fl", "off: as before QO-1");
    loadEvents([]);
  });
});

/** Panel children: one working, one asking you, one ready to close; times fixed so spinners hold still. */
function agents(now: number) {
  const agent = (i: number, name: string, extra: object = {}) => ({
    id: `c${i}`, name, task: "", agent: "worker", surface: `%9${i}`, startTime: now - 61_000, sessionFile: `/tmp/qo-${i}.jsonl`, interactive: true,
    statusState: createStatusState({ startTimeMs: now - 61_000 }), ...extra,
  });
  return [
    agent(1, "api", { activity: { lastText: "running the suite" } }),
    agent(2, "web", { questions: new Map([["q-2", { audience: "user", question: "Ship v1 or v2?" }]]) }),
    agent(3, "db", { persistent: true, lastReport: { re: "wo-1", status: "done", chip: "done", text: "Status: done" } }),
  ] as any[];
}
const PHASES = new Map([["%91", "working"], ["%92", "question"], ["%93", "done"]]);

describe("QO-1: the panel with emoji on", () => {
  it("no children: the pond is quiet; off: as before", () => {
    const one = strip(renderFlockPanelLines([], 120, new Map(), { flockOn: true, autoSpawn: false })[0]);
    assert.match(one, /^🦆 ● flock · 💤 no children, the pond is quiet · ○ autospawn/);
    setEmoji(false);
    assert.match(strip(renderFlockPanelLines([], 120, new Map(), { flockOn: true, autoSpawn: false })[0]), /^🦆 ● flock · no children · ○ autospawn/);
  });

  it("children: the ready-to-close hint flies south; the state glyph column doesn't move (QO-2: its glyphs are emoji)", () => {
    const now = 1_200_000;
    const real = Date.now;
    Date.now = () => now;
    try {
      const on = renderFlockPanelLines(agents(now), 140, PHASES).map(strip);
      setEmoji(false);
      const off = renderFlockPanelLines(agents(now), 140, PHASES).map(strip);
      assert.equal(on.length, off.length);
      // Every row's glyph sits where it sat, 2 columns wide.
      const rows = (lines: string[]) => lines.filter((line) => /^│ \d› /.test(line));
      const column = (line: string, text: string) => visibleWidth(line.slice(0, line.indexOf(text)));
      for (const [i, row] of rows(on).entries()) assert.equal(column(row, "01:01"), column(rows(off)[i], "01:01") + 1, row);
      assert.deepEqual(rows(on).map((line) => [...line][5]), ["🧊", "❓", "🏁"]);
      setEmoji(true);
      assert.match(strip(renderFlockPanelLines(agents(now).slice(2), 140, PHASES).at(-1)!), /^╰ 🏁 db is ready to fly south · \/flock then c to close/);
      setEmoji(false);
      assert.match(strip(renderFlockPanelLines(agents(now).slice(2), 140, PHASES).at(-1)!), /db is ready to close · \/flock then c ─/);
    } finally {
      Date.now = real;
    }
  });

  it("width sweep 40–200: every framed line exactly as wide, with and without children, goal and recap", () => {
    const now = 1_200_000;
    const real = Date.now;
    Date.now = () => now;
    try {
      const goal = { objective: "Ship odds v2 🦆", criteria: ["tests"], accepted: [true], status: "active" } as any;
      for (let width = 40; width <= 200; width++) {
        for (const panel of [{ flockOn: true, autoSpawn: true, goal }, { flockOn: true, autoSpawn: false, goal, recap: { text: "all good", timestamp: new Date(now).toISOString() } }]) {
          const lines = renderFlockPanelLines(agents(now), width, PHASES, panel, 40, ["main", "$0.12"]);
          assert.ok(lines.every((line) => visibleWidth(line) === width), `${width}: ${lines.map(strip).join("\n")}`);
        }
        const empty = renderFlockPanelLines([], width, new Map(), { flockOn: true, autoSpawn: false }, 40, ["main"]);
        assert.ok(empty.every((line) => visibleWidth(line) <= width), `${width} empty`);
        const goalOnly = renderFlockPanelLines([], width, new Map(), { flockOn: true, autoSpawn: false, goal });
        assert.ok(goalOnly.every((line) => visibleWidth(line) === width), `${width} goal only: ${goalOnly.map(strip).join("\n")}`);
      }
    } finally {
      Date.now = real;
    }
  });
});

const kid = (name: string, extra: any = {}) => ({ name, glyph: "●", identity: name, status: "working", cwd: `/r/${name}`, queued: [], questions: [], reminded: false, ...extra });
const feedEvent = (n: number, rest: Partial<FlockEvent> = {}): FlockEvent => ({ v: 1, ts: Date.parse("2026-12-10T07:00:00Z") + n * 60_000, kind: "info", level: "info", text: `event ${n}`, ...rest });
const dashboardData = (over: any = {}) => {
  const events = [
    feedEvent(1, { kind: "review", child: "api", level: "warn", text: "api ◆ review rv-2 on order 3 @abc1234: BLOCK · 1 P0 · by gpt-6.2-sol" }),
    feedEvent(2, { kind: "order", child: "api", text: "api ← lead: order 4 · Fix rv-2 findings" }),
    feedEvent(3, { kind: "review", child: "api", text: "api ◆ review rv-3 on order 4 @def5678: OK · by gpt-6.2-sol" }),
    feedEvent(4, { kind: "close", child: "db", text: "db ○ closed by you" }),
    feedEvent(5, { kind: "error", child: "web", level: "error", text: "web ✗ subagent failed: getaddrinfo ENOTFOUND x" }),
  ];
  return {
    name: "🦆 ● flock", title: "2 working", counts: "2 working", flockOn: true, autoSpawn: false, autoClose: true, reviewMode: "ask", reviewRounds: 1, unread: 2,
    goal: { objective: "Ship odds v2", criteria: ["tests pass", "docs"], status: "active", accepted: [true, true], ticket: "ABC-12" },
    children: [kid("api", { order: "wo-4", accepted: ["wo-4"] }), kid("web", { status: "failed", attention: "failed" })],
    timeline: (name: string) => buildTimeline({ name, entries: [] }),
    events: () => events,
    now: () => Date.parse("2026-12-10T07:30:00Z"),
    legend: legendLines,
    ...over,
  };
};
const worktrees = [{ path: "/r/api/.worktrees/api-1a2b", branch: "feat/X-1", root: "/r/api", target: "main", merged: true, live: false }];
function dashboard(view: any, tab: (typeof TABS)[number], extra: any = {}, rows = 40) {
  const settings = { view: () => ({ flockOn: true, autoSpawn: false, emoji: emojiOn() }), change: () => true };
  const deps = { worktrees: () => worktrees, settings, ...extra };
  return new FlockDashboard({ terminal: { rows }, requestRender() {} }, () => view, () => {}, dashboardPlace({ tab, selected: HOME }), deps as any);
}

describe("QO-1: the dashboard with emoji on", () => {
  it("tabs, Home, Feed, Worktrees, Goal, Settings and Legend wear their emoji; the help names the switch", () => {
    const screen = (tab: (typeof TABS)[number], view = dashboardData(), width = 200) => dashboard(view, tab).render(width).map(strip).join("\n");
    const home = screen("children");
    assert.match(home, /^╭ 🦆 ● flock · \[🐥 Children\] 🍞 Feed 🪺 Worktrees 🥅 Goal 🔧 Settings 📜 Legend · 2 working/);
    assert.match(home, /🏡 Home/);
    // Where all the tabs fit only without their emoji, they drop the emoji before the tabs go.
    const tight = dashboard(dashboardData(), "feed").render(135).map(strip)[0];
    assert.match(tight, /^╭ 🦆 ● flock · Children \[Feed\] Worktrees Goal Settings Legend · 2 working/, tight);
    assert.match(home, /goal +◎ Ship odds v2 · active · 2\/2 checks 🏆/);
    assert.match(home, /unread +📬 2 unread · M mark all seen/);
    assert.match(home, /BLOCK · 1 P0 · by gpt-6\.2-sol · 🦆 rubber duck says no/);
    assert.match(home, /order 4 · Fix rv-2 findings · 🩹 patching/);
    assert.match(home, /OK · by gpt-6\.2-sol · LGTM: looks good to mallard 🦆/);
    assert.match(home, /db ○ closed by you · 🪶 left the flock/);
    assert.match(home, /ENOTFOUND x · 📡 DNS said no/);
    assert.match(screen("children", dashboardData({ children: [], counts: QUIPS.quietPond })), /💤 no children, the pond is quiet/);
    assert.match(screen("children", dashboardData({ children: [kid("api")] })), /Nothing needs you\. Go touch grass 🌱/);
    assert.match(screen("feed"), /├─ 🍞 Feed · all children · all kinds/);
    assert.match(screen("feed", dashboardData({ events: () => [] })), /🍞 No events yet: no crumbs/);
    assert.match(screen("worktrees"), /├─ 🪺 Worktrees · 1 · 1 to prune/);
    assert.match(strip(dashboard(dashboardData(), "worktrees", { worktrees: () => [] }).render(200).join("\n")), /🪺 No nests: no flock worktrees/);
    assert.match(screen("goal"), /├─ 🥅 Goal · 2\/2 checks · 🏆 all checks green, ship it \(responsibly\)/);
    assert.match(screen("settings"), /├─ 🔧 Settings[^]*emoji +● on 🦆 quack ops/);
    assert.match(screen("legend"), /├─ 📜 Legend · what the colours mean/);
    assert.ok(legendLines().some((line) => strip(line).startsWith("Quack Ops  decoration only")));
    assert.ok(!legendLines(30).some((line) => strip(line).startsWith("🦆⠋ the duck's spinner")), "a Quack Ops line too wide for the tab is left out");
    const help = dashboard(dashboardData(), "feed", {}, 150);
    help.handleInput("?");
    assert.match(strip(help.render(200).join("\n")), /🦆 Quack Ops: , → emoji or \/fl emoji off for plain text\. git blame says it was the duck\./);
  });

  it("M: inbox zero", () => {
    const view = dashboardData({ markAllSeen: () => 2 });
    const dash = dashboard(view, "children");
    dash.handleInput("M");
    assert.match(strip(dash.render(160).at(-1)!), /📭 inbox zero\. Achievement unlocked\. marked 2 children seen/);
  });

  it("width sweep 40–200 on every tab, list and details, help too: every line exactly as wide", () => {
    for (const tab of TABS) {
      for (const view of [dashboardData(), dashboardData({ children: [], counts: QUIPS.quietPond, events: () => [] })]) {
        const dash = dashboard(view, tab);
        for (let width = 40; width <= 200; width++) {
          const lines = dash.render(width);
          assert.ok(lines.every((line) => visibleWidth(line) === width), `${tab} at ${width}:\n${lines.map(strip).join("\n")}`);
        }
      }
    }
    const details = new FlockDashboard({ terminal: { rows: 40 }, requestRender() {} }, () => dashboardData(), () => {}, dashboardPlace({ selected: "api", focus: "detail" }));
    const help = dashboard(dashboardData(), "goal");
    help.handleInput("?");
    for (let width = 40; width <= 200; width++) {
      for (const dash of [details, help]) assert.ok(dash.render(width).every((line) => visibleWidth(line) === width), `${width}`);
    }
  });

  it("off: no catalog emoji anywhere in the dashboard (the title's 🦆 predates QO-1)", () => {
    setEmoji(false);
    const quack = new Set<string>(Object.values(QUACK).filter((emoji) => emoji !== QUACK.duck));
    for (const tab of TABS) {
      const text = dashboard(dashboardData(), tab).render(200).join("\n");
      for (const [char] of text.matchAll(/\p{Extended_Pictographic}/gu)) assert.ok(!quack.has(char), `${tab}: ${char}`);
      assert.doesNotMatch(text, /rubber duck|mallard|touch grass|quack ops/i, tab);
    }
  });
});

describe("QO-1: settings row and child card", () => {
  it("the Settings tab's emoji row", () => {
    const rows = new FlockSettings({ requestRender() {} }, () => ({ flockOn: true, autoSpawn: false, emoji: true }), () => true, () => {}, "emoji").lines().map(strip);
    assert.equal(rows.at(-1), " › emoji        ● on 🦆 quack ops");
    setEmoji(false);
    assert.equal(new FlockSettings({ requestRender() {} }, () => ({ flockOn: true, autoSpawn: false, emoji: false }), () => true, () => {}).lines().map(strip).at(-1), "   emoji        ○ off");
  });

  it("the card's next steps: fly south, napping, patching, the owl; a failure keeps its error whole", () => {
    assert.equal(nextStep("done")!.full, "🏁 Ready to close and fly south · /quit closes this pane, or /flock → Back to lead");
    assert.equal(nextStep("reported", false, "parked", "hold on")!.full, "Parked by the lead, 🛌 napping by the pond · hold on");
    assert.equal(nextStep("failed", false, undefined, "model error: Request timed out.")!.full, "🍳 Failed · model error: Request timed out. · retry here, or /flock → Back to lead");
    assert.equal(reviewCard({ phase: "fixing", text: "fixing rv-2 · 1 P0" })!.next.full, "🩹 Fixing rv-2 · its findings (1 P0) were sent back; the next report decides");
    assert.equal(reviewCard({ phase: "reviewing", text: "reviewing rv-2" })!.next.full, "🦉 Under review rv-2 · a reviewer checks this work; wait for its verdict");
    setEmoji(false);
    assert.equal(nextStep("done")!.full, "Ready to close · /quit closes this pane, or /flock → Back to lead");
    assert.equal(nextStep("reported", false, "parked", "hold on")!.full, "Parked by the lead · hold on");
  });
});

// The runningSubagents map is shared with the other files only when run together; leave it as found.
afterEach(() => runningSubagents.clear());
