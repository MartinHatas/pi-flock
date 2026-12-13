// QO-2 "Quack glyphs": with emoji on, the UI's structure wears emoji too: state and review glyphs, switches, the goal
// badge, the narrow header counts and the legend, every glyph slot 2 columns. A layout whose emoji don't fit is drawn
// plain, all of it at once. The rest of the suite runs with emoji off (helpers.ts): those are the off snapshots.
import { child, fixture, lead, registryDir, report, repo, strip } from "./review-fixtures.ts";
import { at, busy, flock, GOAL, NOW, PHASES, skeleton, STRUCTURE, WIDTHS } from "./quack-fixtures.ts";
import { until } from "./helpers.ts";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { plainGlyphs, setEmoji } from "../pi-extension/subagents/flair.ts";
import { glyphOf, PALETTE, stillMotion, REPORTED_PALETTE, REVIEW_CAP_TEXT, REVIEW_PALETTE, reviewGlyph, switchDot } from "../pi-extension/subagents/palette.ts";
import { goalBadgeLabel } from "../pi-extension/subagents/goal.ts";
import { dashboardView, legendLines, panelHeader, panelLineBudget, renderFlockPanelLines, widgetGlyph, WIDGET_PHASE } from "../pi-extension/subagents/panel.ts";
import { dashboardPlace, FlockDashboard, HOME, TABS } from "../pi-extension/subagents/flock-dashboard.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { FlockSettings } from "../pi-extension/subagents/flock-settings.ts";
import { runningSubagents } from "../pi-extension/subagents/state.ts";
import { deliverPendingReport } from "../pi-extension/subagents/orders.ts";
import { queueReport } from "../pi-extension/subagents/reports.ts";
import { reviewGate } from "../pi-extension/subagents/review.ts";
import { buildTimeline } from "../pi-extension/subagents/timeline.ts";
import { SPINNER_FRAMES, SPINNER_INTERVAL_MS } from "../pi-extension/subagents/progress.ts";

beforeEach(() => setEmoji(true));
afterEach(() => {
  setEmoji(false);
  runningSubagents.clear();
});



/** rv-24: the visible column of every glyph in the panel's glyph gutter: child rows (`│ 1› `) and reviewer lines (`↳ `, or on their own row). */
function glyphGutter(lines: string[]): number[] {
  return lines.map(strip).flatMap((line) => {
    const reviewer = /rv-\d+ (of \S+ )?reviewing/.test(line);
    const at = /^│ \d› /.exec(line) ?? (reviewer ? /^│ +↳ /.exec(line) ?? /^│ +/.exec(line) : null);
    return at ? [visibleWidth(at[0])] : [];
  });
}
/** A child row of the panel: `│ 1› <glyph> 01:01  …`; the visible columns where its glyph and its time start. */
function rowColumns(line: string): { glyph: number; time: number } | undefined {
  const text = strip(line);
  const match = /^│ \d› /.exec(text);
  const time = text.indexOf("01:01");
  return match && time > 0 ? { glyph: visibleWidth(match[0]), time: visibleWidth(text.slice(0, time)) } : undefined;
}

describe("QO-2: the glyph set", () => {
  it("every state, step and review has its emoji; every glyph slot is 2 columns on, the plain glyph off", () => {
    const table = (palette: Record<string, { glyph: string; emoji?: string }>) => Object.fromEntries(Object.entries(palette).map(([key, swatch]) => [key, glyphOf(swatch)]));
    assert.deepEqual(table(PALETTE), { working: "◉ ", question: "❓", approval: "🛂", reported: "📨", done: "🏁", interrupted: "🛑", failed: "🍳", ready: "💤" });
    assert.deepEqual(table(REPORTED_PALETTE), { reading: "📖", waiting: "⏳", queued: "📮", parked: "🛌" });
    assert.deepEqual(table(REVIEW_PALETTE), { decision: "🙋", lead: "👔", reviewing: "🦉", ok: "🆗", block: "🚫", fixing: "🩹", failed: "🙈", skipped: "🦘" });
    assert.equal(reviewGlyph({ phase: "skipped", text: REVIEW_CAP_TEXT }), "🧢");
    assert.equal(reviewGlyph({ phase: "skipped", text: "lead: no review" }), "🦘");
    assert.equal(widgetGlyph("starting", 0, true), "🥚");
    assert.equal(widgetGlyph("stalled", 0, true), "🧊");
    assert.equal(widgetGlyph("working", 0, false), "⠋ ", "the spinner, padded");
    for (const state of Object.keys(WIDGET_PHASE) as Array<keyof typeof WIDGET_PHASE>) {
      for (const now of [0, 120, 840]) assert.equal(visibleWidth(widgetGlyph(state, now, false)), 2, state);
      assert.equal(visibleWidth(widgetGlyph(state, 0, true)), 2, state);
    }
    setEmoji(false);
    assert.deepEqual(table(PALETTE), { working: "◉", question: "?", approval: "◆", reported: "●", done: "✓", interrupted: "Ⅱ", failed: "✗", ready: "○" });
    assert.equal(reviewGlyph({ phase: "skipped", text: REVIEW_CAP_TEXT }), "–");
    for (const state of Object.keys(WIDGET_PHASE) as Array<keyof typeof WIDGET_PHASE>) assert.equal(visibleWidth(widgetGlyph(state, 0, false)), 1, state);
    assert.equal(widgetGlyph("starting", 0, true), "◌");
    assert.equal(widgetGlyph("stalled", 0, true), "✗");
  });

  it("switches and the goal badge, in both modes (QO-3: the switches are `●`/`○` in both)", () => {
    assert.deepEqual([strip(switchDot(true)), strip(switchDot(false))], ["●", "○"]);
    assert.deepEqual((["active", "paused", "complete"] as const).map((status) => goalBadgeLabel({ status, ticket: status === "active" ? "ABC-1" : undefined })), ["🥅 goal active · ABC-1", "💤 goal paused", "🏆 goal done"]);
    const header = (panel: any) => strip(at(() => renderFlockPanelLines(flock().slice(0, 1), 200, PHASES, panel))[0]);
    assert.match(header({ flockOn: true, autoSpawn: false, autoClose: true, goal: GOAL }), /^╭ 🦆 ● flock · 🥅 goal active · ABC-1 · 1 stalled ─+ ○ autospawn \| ● autoclose \| review off ╮$/);
    assert.match(strip(renderFlockPanelLines([], 120, new Map(), { flockOn: true, autoSpawn: true })[0]), /^🦆 ● flock · .* · ● autospawn \| ○ autoclose/);
    assert.match(strip(renderFlockPanelLines([], 120, new Map(), { flockOn: false, autoSpawn: true })[0]), /^🦆 ○ flock · \/fl/);
    setEmoji(false);
    assert.deepEqual([strip(switchDot(true)), strip(switchDot(false))], ["●", "○"]);
    assert.deepEqual((["active", "paused", "complete"] as const).map((status) => goalBadgeLabel({ status })), ["◎ goal active", "Ⅱ goal paused", "✓ goal done"]);
    assert.match(header({ flockOn: true, autoSpawn: false, autoClose: true, goal: GOAL }), /^╭ 🦆 ● flock · ◎ goal active · ABC-1 · 1 stalled ─+ ○ autospawn \| ● autoclose \| review off ╮$/);
    assert.match(strip(renderFlockPanelLines([], 120, new Map(), { flockOn: false, autoSpawn: true })[0]), /^🦆 ○ flock · \/fl/);
  });
});

describe("QO-4: the duck's activity slot", () => {
  const panel = { flockOn: true, autoSpawn: false };
  /** The visible columns of `●` and `flock` in the header. */
  const columns = (line: string) => ({ dot: visibleWidth(line.slice(0, line.indexOf("●"))), name: visibleWidth(line.slice(0, line.indexOf("flock"))) });
  const header = (states: Parameters<typeof panelHeader>[0], now: number) => strip(panelHeader(states, 200, now, panel));

  it("one column: every spinner frame while a child works, a space when idle or still; `● flock` never moves", () => {
    for (const emoji of [true, false]) {
      setEmoji(emoji);
      const working = SPINNER_FRAMES.map((_, i) => header(["active"], i * SPINNER_INTERVAL_MS));
      working.forEach((line, i) => assert.ok(line.startsWith(`╭ 🦆${SPINNER_FRAMES[i]}● flock · `), line));
      const idle = header(["idle"], 0);
      assert.ok(idle.startsWith("╭ 🦆 ● flock · "), idle);
      process.env.PI_FLOCK_REDUCED_MOTION = "1";
      const still = SPINNER_FRAMES.map((_, i) => header(["active"], i * SPINNER_INTERVAL_MS));
      delete process.env.PI_FLOCK_REDUCED_MOTION;
      for (const line of still) assert.ok(line.startsWith("╭ 🦆 ● flock · "), line);
      assert.equal(new Set([...working, idle, ...still].map((line) => JSON.stringify(columns(line)))).size, 1, `emoji ${emoji}`);
      // The idle header's counts differ; with the same children the title keeps its width.
      assert.equal(new Set([...working, ...still].map((line) => visibleWidth(line))).size, 1, `emoji ${emoji}`);
    }
  });

  it("the dashboard's name and the one-line panel use the same slot; stillMotion shows a space", () => {
    const name = (now: number) => { Date.now = () => now; return strip(dashboardView([flock()[0]], { ...panel }, PHASES).name); };
    const real = Date.now;
    try {
      assert.equal(name(0), `🦆${SPINNER_FRAMES[0]}● flock`);
      assert.equal(name(SPINNER_INTERVAL_MS), `🦆${SPINNER_FRAMES[1]}● flock`);
      assert.equal(stillMotion(() => name(SPINNER_INTERVAL_MS)), "🦆 ● flock");
    } finally {
      Date.now = real;
    }
    assert.match(strip(renderFlockPanelLines([], 120, new Map(), panel)[0]), /^🦆 ● flock · /);
  });
});

describe("QO-2: the panel", () => {
  it("eight states: emoji glyphs, the state word keeps its colour, glyph and time columns line up", () => {
    const lines = at(() => renderFlockPanelLines(flock(), 160, PHASES, { flockOn: true, autoSpawn: false, goal: GOAL }, 60));
    const rows = lines.filter((line) => rowColumns(line));
    // Ten lines at most: the most urgent five, then `+3 more`.
    assert.deepEqual(rows.map((line) => [...strip(line)][5]), ["🧊", "❓", "🛂", "🍳", "⏳"]);
    assert.match(strip(lines.at(-2)!), /\+3 more · 1 idle · 1 interrupted · 1 ready to close/);
    assert.deepEqual(new Set(rows.map((line) => JSON.stringify(rowColumns(line)))), new Set([JSON.stringify({ glyph: 5, time: 8 })]));
    // The colour is on the word: asking's row paints `asking` amber.
    assert.ok(rows[1].includes(`${PALETTE.question.ansi} asking`), rows[1]);
    assert.match(strip(lines.at(-1)!), /^╰ ❓ web needs your answer · \/fl then a/);
  });

  it("header counts: words when wide, `1🦆 1❓ …` when narrow, then plain glyph counts", () => {
    const header = (width: number) => strip(at(() => panelHeader(["active", "asking", "ready", "idle"], width, NOW, { flockOn: true, autoSpawn: false, goal: GOAL })));
    // A child works: QO-4's slot between the duck and the dot holds the spinner.
    assert.match(header(200), /^╭ 🦆[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]● flock · 🥅 goal active · ABC-1 · 1 working · 1 asking · 1 idle · 1 ready to close ─/);
    const shorts = WIDTHS.map(header).filter((line) => /\d🦆/.test(line));
    assert.ok(shorts.length, "some width shows the emoji counts");
    for (const line of shorts) assert.match(line, /1🦆 1❓ 1💤 1🏁/, line);
    const plain = WIDTHS.map(header).filter((line) => /\d[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◉]/.test(line));
    assert.ok(plain.length, "narrower: the plain counts");
    for (const line of plain) assert.ok(!/[🥅❓💤🏁]/u.test(line) && !/\d🦆/u.test(line), line);
    for (const width of WIDTHS) assert.equal(visibleWidth(at(() => panelHeader(["active", "asking", "ready", "idle"], width, NOW, { flockOn: true, autoSpawn: false, goal: GOAL }))), width);
    // TG-3b: and with the telegram switch, in each state.
    for (const telegram of ["on", "off", "error"]) for (const width of WIDTHS) assert.equal(visibleWidth(at(() => panelHeader(["active", "asking", "ready", "idle"], width, NOW, { flockOn: true, autoSpawn: false, goal: GOAL, telegram } as any))), width);
  });

  it("width sweep 30–200: children, no children, goal, nested reviewers; exact width, one glyph column per render", async () => {
    const t = await reviewing();
    // The lead's boot set the switch from flock.defaults (off in tests).
    setEmoji(true);
    const cases: Array<[string, () => string[][]]> = [
      ["children", () => WIDTHS.map((width) => at(() => renderFlockPanelLines(flock(), width, PHASES, { flockOn: true, autoSpawn: true, goal: GOAL, recap: { text: "all good", timestamp: new Date(NOW).toISOString() }, telegram: "on" } as any, 60, ["main", "$0.12"])))],
      ["no children", () => WIDTHS.map((width) => renderFlockPanelLines([], width, new Map(), { flockOn: true, autoSpawn: false }, 40, ["main"]))],
      // TG-3b: the telegram switch in the one-line panel.
      ["no children, telegram", () => WIDTHS.map((width) => renderFlockPanelLines([], width, new Map(), { flockOn: true, autoSpawn: false, telegram: "error" } as any, 40, ["main"]))],
      ["goal only", () => WIDTHS.map((width) => renderFlockPanelLines([], width, new Map(), { flockOn: true, autoSpawn: false, goal: GOAL }))],
      ["nested reviewer", () => WIDTHS.map((width) => renderFlockPanelLines([t.api, t.rv], width, t.phases, { flockOn: true, autoSpawn: false, reviewMode: "always" } as any))],
      ["top-level reviewer", () => WIDTHS.map((width) => at(() => renderFlockPanelLines([t.rv as any, ...flock().slice(1, 2)], width, new Map([...t.phases, ...PHASES]), { flockOn: true, autoSpawn: false } as any)))],
    ];
    for (const [kind, renders] of cases) {
      renders().forEach((lines, i) => {
        const width = WIDTHS[i];
        const framed = kind.startsWith("no children") ? lines.every((line) => visibleWidth(line) <= width) : lines.every((line) => visibleWidth(line) === width);
        assert.ok(framed, `${kind} at ${width}:\n${lines.map(strip).join("\n")}`);
        const columns = new Set(lines.map(rowColumns).filter(Boolean).map((column) => JSON.stringify(column)));
        assert.ok(columns.size <= 1, `${kind} at ${width}: ${[...columns]}`);
        // With emoji glyphs, reviewer lines share the child rows' glyph column.
        if (STRUCTURE.test(lines.map(strip).join("\n"))) assert.ok(new Set(glyphGutter(lines)).size <= 1, `${kind} at ${width}:\n${lines.map(strip).join("\n")}`);
      });
    }
    // The reviewer's line under its subject, with the owl or the spinner as its glyph.
    const nested = renderFlockPanelLines([t.api, t.rv], 120, t.phases, { flockOn: true, autoSpawn: false, reviewMode: "always" } as any).map(strip);
    assert.match(nested.find((line) => line.includes("↳"))!, /^│  ↳ [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]  rv-1 reviewing \d+s · gpt-6\.2-sol/);
  });

  it("too narrow for the emoji: the whole panel is drawn with the plain glyphs (rv-24: its flair as the switch says)", () => {
    let plain = 0;
    for (const width of WIDTHS) {
      const render = () => at(() => renderFlockPanelLines(flock(), width, PHASES, { flockOn: true, autoSpawn: false, goal: GOAL }, 60));
      const on = render();
      const glyphs = plainGlyphs(render);
      if (JSON.stringify(on) === JSON.stringify(glyphs)) plain++;
      else assert.equal(skeleton(on).join("\n"), skeleton(glyphs).join("\n"), `${width}`);
    }
    assert.ok(plain > 0 && plain < WIDTHS.length, `${plain} plain widths`);
  });
});

/** The gate started rv-1 for `api`'s done report; `rv`, its reviewer, works. As in review-nesting.test.ts. */
async function reviewing() {
  const pi = lead();
  const { cwd, base, sha } = repo();
  const api = child("api", cwd, base);
  reviewGate.mode = "always";
  queueReport(api.sessionFile, report(sha));
  deliverPendingReport(api);
  await until(() => pi.contents().length === 1, "the report");
  const review = pi.launches[0].review;
  const rv = { id: "review-api", name: "review-api", agent: "reviewer", task: "", surface: "%rv", startTime: Date.now() - 41_000, interactive: false, sessionFile: join(fixture.root, "review-api.jsonl"), registryDir: registryDir(), cwd: fixture.root, review, statusState: createStatusState({ startTimeMs: Date.now() - 41_000 }) };
  return { api, rv, phases: new Map([[api.surface, "done"], [rv.surface, "working"]]) };
}

/** The dashboard over the eight-state flock, its view built on every call as the lead's is. */
function dashboard(tab: (typeof TABS)[number], selected: string = HOME) {
  const view = () => {
    const base = at(() => dashboardView(flock(), { flockOn: true, autoSpawn: false, autoClose: true, reviewMode: "ask", reviewRounds: 1, goal: GOAL, telegram: "on" } as any, PHASES, []));
    return { ...base, events: () => [], now: () => NOW, timeline: (name: string) => buildTimeline({ name, entries: [] }) };
  };
  const settings = { view: () => ({ flockOn: true, autoSpawn: false, emoji: true }), change: () => true };
  return new FlockDashboard({ terminal: { rows: 40 }, requestRender() {} }, view as any, () => {}, dashboardPlace({ tab, selected }), { worktrees: () => [], settings } as any);
}

/** The Children list's child rows: the visible column of each row's badge (`◆9N`). */
const listBadges = (lines: string[]) => lines.map(strip).flatMap((line) => {
  const list = line.split("│")[1] ?? "";
  // The badge, not the approval glyph `◆`.
  const badge = list.search(/◆\d/);
  return /\d› /.test(list) && badge >= 0 ? [visibleWidth(list.slice(0, badge))] : [];
});

describe("QO-2: the dashboard", () => {
  it("the list, Home and the title wear the emoji glyphs, switches and goal badge", () => {
    const screen = dashboard("children").render(320).map(strip);
    assert.match(screen[0], /^╭ 🦆 ● flock · \[🐥 Children\] .* · 🥅 goal active · ABC-1 · .* ○ autospawn \| ● autoclose \| ● telegram \| review ask ×1 · , settings ╮$/);
    const list = screen.map((line) => line.split("│")[1] ?? "").filter((cell) => /\d› /.test(cell));
    assert.deepEqual(list.map((cell) => [...cell.trim()][3]), ["🧊", "❓", "🛂", "🛑", "🍳", "💤", "⏳", "🏁"]);
    assert.match(screen.join("\n"), / ⌂  {1,3}Home/);
    assert.match(screen.join("\n"), /❓ ◆92 web  asking · question 2 → YOU/);
    assert.match(screen.join("\n"), /switches [●○] /);
  });

  it("width sweep 30–200 on every tab and a child's details: exact width; the list's names line up", () => {
    for (const [tab, selected] of [...TABS.map((tab) => [tab, HOME] as const), ["children", "web"] as const]) {
      const dash = dashboard(tab, selected);
      for (const width of WIDTHS) {
        const lines = dash.render(width);
        assert.ok(lines.every((line) => visibleWidth(line) === width), `${tab} at ${width}:\n${lines.map(strip).join("\n")}`);
        assert.ok(new Set(listBadges(lines)).size <= 1, `${tab} at ${width}:\n${lines.map(strip).join("\n")}`);
      }
    }
  });

  it("a list row too wide for its emoji: the whole dashboard is drawn with the plain glyphs; else its layout is theirs", () => {
    let plain = 0;
    for (const width of WIDTHS) {
      const on = dashboard("children").render(width);
      const glyphs = plainGlyphs(() => dashboard("children").render(width));
      if (JSON.stringify(on) === JSON.stringify(glyphs)) plain++;
      else assert.equal(skeleton(on).join("\n"), skeleton(glyphs).join("\n"), `${width}`);
    }
    assert.ok(plain > 0 && plain < WIDTHS.length, `${plain} plain widths`);
  });
});

describe("QO-2: the legend", () => {
  it("emoji keys a column wider, aligned; plain only narrower than its key column", () => {
    const meaning = (lines: string[], text: string) => {
      const line = strip(lines.find((line) => strip(line).includes(text))!);
      return visibleWidth(line.slice(0, line.indexOf(text)));
    };
    const keys: Array<[string, string]> = [["asking", "asked a question"], ["idle", "no order running"], ["review?", "a reviewer could check"], ["BLOCK", "BLOCK or a P0"], ["order 7", "the open order"],
      ["⏰", "a reminder went out"], ["1›", "Alt+1…9 in the lead"], ["↳ rv-2", "the running reviewer"], ["waiting", "reported, and the lead's run"], ["lead reading", "the lead's run is reading"], ["no status line", "its report has no readable"]];
    const wide = legendLines(200);
    assert.ok(wide.map(strip).some((line) => line.startsWith("🦉 reviewing       a reviewer checks")));
    assert.ok(wide.map(strip).some((line) => /^🧊 stalled +🥚 launching +🧢 review cap$/.test(line)));
    const on = keys.map(([, text]) => meaning(wide, text));
    assert.deepEqual(on.slice(0, 4), [19, 19, 19, 19], "the state and review keys line up");
    setEmoji(false);
    const off = keys.map(([, text]) => meaning(legendLines(200), text));
    // Every key a column wider than plain, glyph-less ones too.
    assert.deepEqual(on, off.map((column) => column + 1));
    setEmoji(true);
    // A scrolled body: emoji at every width its key column fits, plain below it, all one or the other.
    for (const width of [...WIDTHS, 29, 20]) {
      const lines = legendLines(width).map(strip);
      const emoji = width >= 30;
      assert.equal(lines[1].startsWith("❓"), emoji, `${width}`);
      const key = lines.slice(0, lines.indexOf("Quack Ops  decoration only (, → emoji)"));
      assert.ok(emoji ? !key.some((line) => /^[?◆●✓Ⅱ✗○◇◈◌↻!–] /.test(line)) : !key.some((line) => /^[❓🛂📨🏁🛑🍳💤⏳📖📮🛌🙋👔🦉🆗🚫🩹🙈🦘]/u.test(line)), `${width}`);
    }
  });
});

// rv-24: emoji may never change a layout compared with plain glyphs: same lines, rows, order and snippets.


describe("rv-24: emoji never change the layout", () => {
  it("P1-1: six children at 62×27: the emoji panel keeps plain's rows, order and inline snippets, or is drawn plain", () => {
    // Five interrupted children with a snippet each and one asking (the review's case: on 841df48 the emoji pushed
    // the first snippet onto a line of its own, overflowing the panel's nine lines).
    const panel = { flockOn: true, autoSpawn: false };
    const six = () => busy(6);
    const phases = new Map([...PHASES.keys()].slice(0, 6).map((surface, i) => [surface, i === 1 ? "question" : "interrupted"]));
    const on = at(() => renderFlockPanelLines(six(), 62, phases, panel, 27));
    setEmoji(false);
    const off = at(() => renderFlockPanelLines(six(), 62, phases, panel, 27));
    setEmoji(true);
    const body = (lines: string[]) => skeleton(lines.slice(1, -1));
    assert.ok(!STRUCTURE.test(on.slice(1, -1).map(strip).join("\n")) || JSON.stringify(body(on)) === JSON.stringify(body(off)), `on:\n${on.map(strip).join("\n")}\noff:\n${off.map(strip).join("\n")}`);
    assert.equal(on.length, off.length);
  });

  it("P1-2: a nested reviewer's glyph sits in its subject's glyph column", async () => {
    const t = await reviewing();
    setEmoji(true);
    const lines = renderFlockPanelLines([t.api, t.rv], 120, t.phases, { flockOn: true, autoSpawn: false, reviewMode: "always" } as any).map(strip);
    const subject = lines.find((line) => /^│ \d› /.test(line))!;
    const reviewer = lines.find((line) => line.includes("↳") && line.includes("rv-1 reviewing"))!;
    const glyphAt = (line: string, after: RegExp) => visibleWidth(line.slice(0, line.search(after)));
    assert.equal(glyphAt(reviewer, /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏🦉]/u), glyphAt(subject, /🏁/u), `${subject}\n${reviewer}`);
  });

  it("QO-3: the switches read the same with emoji on and off: panel, one-line panel, dashboard, Settings", () => {
    const SWITCHES = /\S+ autospawn \| \S+ autoclose \| \S+ telegram \| review .*?(?= ╮|$| · , settings)/u;
    const surfaces = () => {
      // TG-3b: the telegram switch too, on every surface.
      const panel = { flockOn: true, autoSpawn: false, autoClose: true, reviewMode: "ask", reviewRounds: 1, goal: GOAL, telegram: "error" } as any;
      const screen = dashboard("children").render(320);
      const settings = new FlockSettings({ requestRender() {} }, () => ({ flockOn: true, autoSpawn: false, autoClose: true, emoji: true, recap: { on: true, delaySeconds: 60 }, telegram: "on" as const }), () => true, () => {}).lines();
      return {
        header: SWITCHES.exec(at(() => renderFlockPanelLines(flock().slice(0, 1), 200, PHASES, panel))[0])![0],
        oneLine: SWITCHES.exec(renderFlockPanelLines([], 120, new Map(), panel)[0])![0],
        off: renderFlockPanelLines([], 120, new Map(), { flockOn: false, autoSpawn: true })[0],
        dashboard: [SWITCHES.exec(screen[0])![0], screen.map(strip).find((line) => line.includes("switches "))!.replace(/│/g, "").trim()],
        // The emoji row's quip is flair, not a switch.
        settings: settings.map((row) => row.replace(/ \S+ quack ops$/u, "")),
      };
    };
    const on = surfaces();
    assert.match(strip(on.header), /^○ autospawn \| ● autoclose \| ● telegram \| review ask/);
    assert.ok(on.settings.some((row) => /telegram +● on/.test(strip(row))));
    setEmoji(false);
    assert.deepEqual(on, surfaces());
  });
});


