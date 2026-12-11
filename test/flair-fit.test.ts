// QO-1 fix round (rv-23): flair is the first thing to drop. Tool rows already on screen follow /fl emoji; a line whose
// flair doesn't fit is drawn plain before anything else is cut; a sweep over every flaired line kind at 30–200 columns.
import "./helpers.ts";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { createMockExtensionApi } from "./helpers.ts";
import { emojiOn, setEmoji } from "../pi-extension/subagents/flair.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { dashboardView, renderFlockPanelLines } from "../pi-extension/subagents/panel.ts";
import { dashboardPlace, FlockDashboard, HOME, TABS } from "../pi-extension/subagents/flock-dashboard.ts";
import { loadEvents, messageEvent, recordEvent, sendEvent, type FlockEvent } from "../pi-extension/subagents/events.ts";
import { compactMessageLine } from "../pi-extension/subagents/renderers.ts";
import { nextStep, reviewCard } from "../pi-extension/subagents/child-phase.ts";
import { registerProgress, type ProgressState } from "../pi-extension/subagents/progress.ts";
import { buildTimeline } from "../pi-extension/subagents/timeline.ts";
import { setTranscriptMode } from "../pi-extension/subagents/transcript.ts";

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
const theme = { fg: (_c: string, text: string) => text, bg: (_c: string, text: string) => text, bold: (text: string) => text, inverse: (text: string) => text };
const WIDTHS = Array.from({ length: 171 }, (_, i) => 30 + i);

/** Words the puns replace by design (`launched api` → `api hatched`, `worktree` → `🪺 nest`); every other word counts. */
// QO-2: `Ⅱ`, the interrupted glyph, is a letter number: a glyph, not a word (🛑 with emoji on).
const PUN_WORDS = new Set(["launched", "launching", "worktree", "ⅱ"]);
// A scroll position (`1–23 of 26`) counts lines, not text: the help's one joke line adds two.
const words = (text: string) => strip(text).replace(/\d+–\d+ of \d+/g, "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word && !PUN_WORDS.has(word));
/** How many of the plain text's words (each as often as it has them) `shown` has whole. */
function kept(shown: string, plain: string): number {
  const have = new Map<string, number>();
  for (const word of words(shown)) have.set(word, (have.get(word) ?? 0) + 1);
  const want = new Map<string, number>();
  for (const word of words(plain)) want.set(word, (want.get(word) ?? 0) + 1);
  return [...want].reduce((sum, [word, n]) => sum + Math.min(n, have.get(word) ?? 0), 0);
}
/**
 * The sweep: `render(width)` with emoji on keeps at least as many of the plain text's words as with emoji off, at every
 * width from 30 to 200. `plain` is the uncut plain text, rendered wide.
 */
function sweep(kind: string, render: (width: number) => string) {
  setEmoji(false);
  const whole = render(1000);
  for (const width of WIDTHS) {
    setEmoji(false);
    const off = render(width);
    setEmoji(true);
    const on = render(width);
    assert.ok(kept(on, whole) >= kept(off, whole), `${kind} at ${width}:\non:  ${strip(on)}\noff: ${strip(off)}`);
  }
}

/**
 * QO-2: a scrolled body (the Legend, the Children `?` help) keeps its emoji glyphs at every width their key column fits,
 * so it may reflow by a line; nothing is cut. Drawn tall enough to show all of it: every word of the plain body is there
 * with emoji on too (reachable by scrolling), and every line is exactly `width`.
 */
function sweepScrolled(kind: string, render: (width: number) => string) {
  for (const width of WIDTHS) {
    setEmoji(false);
    const off = render(width);
    setEmoji(true);
    const on = render(width);
    for (const body of [off, on]) assert.ok(body.split("\n").every((line) => visibleWidth(line) === width), `${kind} at ${width}:\n${strip(body)}`);
    assert.equal(kept(on, off), words(off).length, `${kind} at ${width}:\non:  ${strip(on)}\noff: ${strip(off)}`);
  }
}

beforeEach(() => setEmoji(true));
afterEach(() => setEmoji(false));

function leadPi() {
  const pi = createMockExtensionApi();
  (subagentsModule as any).default(pi.api);
  pi.startSession();
  setEmoji(true);
  setTranscriptMode("compact");
  return { tool: (name: string) => pi.registeredTools.find((item) => item.name === name) };
}
const rows = (component: any, width = 120) => component.render(width).map((line: string) => strip(line).trimEnd()).join("\n");

const launchArgs = { agent: "repo", name: "api", cwd: "/r/api", task: "Goal: ship the odds endpoint" };
const started = { content: [{ type: "text", text: "launched" }], details: { name: "api", agent: "repo", status: "started", messageId: "wo-1", worktree: { path: "/r/api/.worktrees/api-1a2b", branch: "feat/X-1" } } };
const refused = { content: [{ type: "text", text: "Child launch not approved. No pane or worktree created; run /fl settings and turn autospawn on to skip it." }], details: { error: "approval required" } };
const msgRefused = { content: [{ type: "text", text: "No child named \"web\". Open children: api. Use subagent to launch it first." }], details: { error: "unknown child" } };
const reviewStarted = { content: [{ type: "text", text: "Review rv-3 started" }], details: { id: "rv-3", state: "running" } };
const reviewRefused = { content: [{ type: "text", text: "No report of api waits for your review decision." }], details: { error: "nothing to decide" } };
const reopened = { content: [{ type: "text", text: "reopened" }], details: { name: "api", status: "started", kind: "order", messageId: "wo-2" } };

describe("rv-23 1: tool rows already in the transcript follow /fl emoji", () => {
  it("launch, launching, refusals and the review start drop their flair when it's switched off, and get it back", () => {
    const t = leadPi();
    const context = (args: any) => ({ args, state: {}, expanded: false, isPartial: false });
    const cases: Array<[string, any, string | RegExp, string | RegExp]> = [
      ["launched", t.tool("subagent").renderResult(started, { expanded: false }, theme, context(launchArgs)), "🐣 api hatched (repo) on feat/X-1 · 🪺 nest …/api-1a2b", "⊕ launched api (repo) on feat/X-1 · worktree …/api-1a2b"],
      ["launching", t.tool("subagent").renderCall(launchArgs, theme, context(launchArgs)), /^🥚 incubating api…/, /^⊕ launching api/],
      ["refused launch", t.tool("subagent").renderResult(refused, { expanded: false }, theme, context(launchArgs)), /^418 I'm a duck: Child launch not approved\./, /^Child launch not approved\./],
      ["refused send", t.tool("subagent_message").renderResult(msgRefused, { expanded: false }, theme, context({ name: "web", message: "x" })), /^418 I'm a duck: No child named/, /^No child named/],
      ["reopened", t.tool("subagent_message").renderResult(reopened, { expanded: false }, theme, context({ name: "api", message: "Fix it" })), /^🐣 reopened api/, /^⊕ reopened api/],
      ["review started", t.tool("subagent_review").renderResult(reviewStarted, { expanded: false }, theme, context({ name: "api" })), /^◉ rv-3 started for api · 🦉 reading your diff…$/, /^◉ rv-3 started for api$/],
      ["review refused", t.tool("subagent_review").renderResult(reviewRefused, { expanded: false }, theme, context({ name: "api" })), /^418 I'm a duck: No report/, /^No report/],
    ];
    for (const [kind, component, on, off] of cases) {
      const check = (want: string | RegExp, text: string) => (typeof want === "string" ? assert.equal(text, want, kind) : assert.match(text, want, kind));
      check(on, rows(component, 200));
      setEmoji(false);
      check(off, rows(component, 200));
      setEmoji(true);
      check(on, rows(component, 200));
    }
  });
});

/** A child's card `width` wide, its next step as `next(…)` gives it now. */
function card(next: () => ProgressState["next"], width: number, phase: ProgressState["phase"] = "failed"): string[] {
  const handlers: Record<string, Function> = {};
  let factory: any;
  const pi: any = { on: (event: string, handler: Function) => { handlers[event] = handler; }, events: { on() {} } };
  const ctx: any = { hasUI: true, ui: { setWidget: (_key: string, make: any) => { factory = make; } }, sessionManager: { getBranch: () => [] } };
  registerProgress(pi, () => ({ title: "FAILED", phase: phase!, identity: "◆5 api", next: next() }));
  handlers.session_start({}, ctx);
  return factory({ terminal: { rows: 40 }, requestRender() {} }, theme).render(width).map(strip);
}

describe("rv-23 2: the failure emoji never cuts the error", () => {
  it("at the width where the plain error just fits, the card with emoji on shows it whole", () => {
    const error = "model error: No API key for provider openai. Run /login and select OpenAI.";
    setEmoji(false);
    // The narrowest card whose plain line still ends its cut after `OpenAI.` (`│` + the text + `…` + `│`).
    const plainLine = card(() => nextStep("failed", false, undefined, error), 200).find((line) => line.includes("↪"))!;
    const width = visibleWidth(plainLine.slice(0, plainLine.indexOf("OpenAI.") + "OpenAI.".length)) + 2;
    const off = card(() => nextStep("failed", false, undefined, error), width).find((line) => line.includes("↪"))!;
    assert.ok(off.includes("Run /login and select OpenAI."), off);
    setEmoji(true);
    const on = card(() => nextStep("failed", false, undefined, error), width).find((line) => line.includes("↪"))!;
    assert.ok(on.includes("Run /login and select OpenAI."), on);
    assert.ok(card(() => nextStep("failed", false, undefined, error), 200).some((line) => line.includes("↪ 🍳 Failed")), "with room the emoji stays");
  });
});

const now = 1_200_000;
function agent(i: number, name: string, extra: object = {}): any {
  return { id: `c${i}`, name, task: "", agent: "worker", surface: `%9${i}`, startTime: now - 61_000, sessionFile: `/tmp/qo-fit-${i}.jsonl`, interactive: true, statusState: createStatusState({ startTimeMs: now - 61_000 }), ...extra };
}
const db = () => agent(3, "db", { persistent: true, lastReport: { re: "wo-1", status: "done", chip: "done", text: "Status: done" } });
const parked = () => agent(4, "web", { lastReport: { re: "wo-2", status: "partial", chip: "partial", text: "Status: partial" }, reply: { kind: "info", seq: 0, text: "Hold until the odds API ships, then rebase on main" } });
const PHASES = new Map([["%93", "done"], ["%94", "reported"]]);
function withNow<T>(run: () => T): T {
  const real = Date.now;
  Date.now = () => now;
  try {
    return run();
  } finally {
    Date.now = real;
  }
}

describe("rv-23 3: the ready-to-close hint keeps its key", () => {
  it("at 45 columns the hint says /flock then c, as it does with emoji off", () => {
    const hint = () => withNow(() => strip(renderFlockPanelLines([db()], 45, PHASES).at(-1)!));
    setEmoji(false);
    assert.match(hint(), /\/flock then c/);
    setEmoji(true);
    assert.match(hint(), /\/flock then c/);
  });
});

const feedEvent = (n: number, rest: Partial<FlockEvent>): FlockEvent => ({ v: 1, ts: Date.parse("2026-12-10T07:00:00Z") + n * 60_000, kind: "info", level: "info", ...rest } as FlockEvent);
const EVENTS = [
  feedEvent(1, { kind: "review", child: "api", level: "warn", text: "api ◆ review rv-2 on order 3 @abc1234: BLOCK · 1 P0 · by gpt-6.2-sol" }),
  feedEvent(2, { kind: "order", child: "api", text: "api ← lead: order 4 · Fix rv-2 findings" }),
  feedEvent(3, { kind: "review", child: "api", text: "api ◆ review rv-3 on order 4 @def5678: OK · by gpt-6.2-sol" }),
  feedEvent(4, { kind: "error", child: "web", level: "error", text: "web ✗ subagent failed: getaddrinfo ENOTFOUND registry.npmjs.org" }),
  feedEvent(5, { kind: "close", child: "db", text: "db ○ closed by you" }),
];
/** The dashboard's view as panel.ts builds it (title and counts under the switch at the time), with a fixed feed. */
function view(agents: any[]) {
  const goal = { objective: "Ship odds v2", criteria: ["tests pass", "docs"], status: "active", accepted: [true, true], ticket: "ABC-12" } as any;
  const base = withNow(() => dashboardView(agents, { flockOn: true, autoSpawn: false, autoClose: true, reviewMode: "ask", reviewRounds: 1, goal }, new Map([["%91", "working"]]), []));
  return { ...base, events: () => EVENTS, now: () => Date.parse("2026-12-10T07:30:00Z"), timeline: (name: string) => buildTimeline({ name, entries: [] }), markAllSeen: () => 2 };
}

function screen(tab: (typeof TABS)[number], over: { agents?: any[]; worktrees?: any[]; help?: boolean; mark?: boolean; rows?: number } = {}) {
  // One dashboard per switch state; its view is built on every call, as the lead's is (QO-2: a plain fallback builds it plain).
  const dashboards = new Map<boolean, FlockDashboard>();
  const make = () => {
    const agents = over.agents ?? [agent(1, "api")];
    const settings = { view: () => ({ flockOn: true, autoSpawn: false, emoji: true }), change: () => true };
    const worktrees = over.worktrees ?? [{ path: "/r/api/.worktrees/api-1a2b", branch: "feat/X-1", root: "/r/api", target: "main", merged: true, live: false }];
    const dash = new FlockDashboard({ terminal: { rows: over.rows ?? 40 }, requestRender() {} }, () => view(agents) as any, () => {}, dashboardPlace({ tab, selected: HOME }), { worktrees: () => worktrees, settings } as any);
    if (over.help) dash.handleInput("?");
    if (over.mark) dash.handleInput("M");
    return dash;
  };
  return (width: number) => {
    const on = emojiOn();
    if (!dashboards.has(on)) dashboards.set(on, make());
    return dashboards.get(on)!.render(width).join("\n");
  };
}

describe("the sweep: flair never costs the plain text a word, 30–200 columns", () => {
  it("tool rows", () => {
    const t = leadPi();
    const context = (args: any) => ({ args, state: {}, expanded: false, isPartial: false });
    const rowsAt = (component: () => any) => (width: number) => rows(component(), width);
    sweep("launched", rowsAt(() => t.tool("subagent").renderResult(started, { expanded: false }, theme, context(launchArgs))));
    sweep("launching", rowsAt(() => t.tool("subagent").renderCall(launchArgs, theme, context(launchArgs))));
    sweep("refused launch", rowsAt(() => t.tool("subagent").renderResult(refused, { expanded: false }, theme, context(launchArgs))));
    sweep("refused send", rowsAt(() => t.tool("subagent_message").renderResult(msgRefused, { expanded: false }, theme, context({ name: "web", message: "x" }))));
    sweep("reopened", rowsAt(() => t.tool("subagent_message").renderResult(reopened, { expanded: false }, theme, context({ name: "api", message: "Fix it" }))));
    sweep("review started", rowsAt(() => t.tool("subagent_review").renderResult(reviewStarted, { expanded: false }, theme, context({ name: "api" }))));
    sweep("review refused", rowsAt(() => t.tool("subagent_review").renderResult(reviewRefused, { expanded: false }, theme, context({ name: "api" }))));
    loadEvents([]);
    recordEvent(messageEvent({ customType: "subagent_review", content: "Review rv-2 of api wo-3 @abc1234: BLOCK · 1 P0 · by m/x", details: { review: { child: "api", id: "rv-2", verdict: "BLOCK", p0: 1, model: "m/x" } } })!);
    recordEvent(sendEvent("lead", "api", "order", "wo-4", undefined, "Fix rv-2 findings"));
    const fix = { content: [{ type: "text", text: "sent" }], details: { name: "api", status: "steered", kind: "order", messageId: "wo-4" } };
    sweep("fix order", rowsAt(() => t.tool("subagent_message").renderResult(fix, { expanded: false }, theme, context({ name: "api", message: "Fix rv-2 findings" }))));
    loadEvents([]);
  });

  it("transcript chips", () => {
    loadEvents([]);
    const verdict = (id: string, v: string, counts: string, extra: object) => ({ customType: "subagent_review", content: `Review ${id} of api wo-3 @abc1234: ${v}${counts} · by github-copilot/gpt-6.2-sol`, details: { review: { child: "api", id, verdict: v, model: "github-copilot/gpt-6.2-sol", ...extra } } });
    const block = verdict("rv-2", "BLOCK", " · 1 P0 · 2 P1", { p0: 1, p1: 2 });
    recordEvent(messageEvent(block)!);
    const order = { customType: "flock_user_message", content: "x", details: { name: "api", kind: "order", id: "wo-4", text: "Fix rv-2 findings" } };
    recordEvent(sendEvent("you", "api", "order", "wo-4", undefined, "Fix rv-2 findings"));
    const ok = verdict("rv-3", "OK", "", {});
    const result = { customType: "subagent_result", content: "Sub-agent \"web\" failed", details: { name: "web", exitCode: 1, errorMessage: "getaddrinfo ENOTFOUND registry.npmjs.org" } };
    const closed = { customType: "subagent_result", content: "closed", details: { name: "db", closed: true } };
    for (const message of [block, order, ok, result, closed]) sweep(message.customType, (width) => compactMessageLine(message.customType, message, theme, width) ?? "");
    loadEvents([]);
  });

  it("the panel: no children, header, ready-to-close hint, parked guide", () => {
    const goal = { objective: "Ship odds v2", criteria: ["tests"], accepted: [true], status: "active" } as any;
    sweep("no children", (width) => renderFlockPanelLines([], width, new Map(), { flockOn: true, autoSpawn: false }, 40, ["main", "$0.12"]).join("\n"));
    sweep("goal, no children", (width) => renderFlockPanelLines([], width, new Map(), { flockOn: true, autoSpawn: false, goal }).join("\n"));
    sweep("ready to close", (width) => withNow(() => renderFlockPanelLines([db()], width, PHASES, { flockOn: true, autoSpawn: false }, 40, ["main", "$0.12"]).join("\n")));
    sweep("parked", (width) => withNow(() => renderFlockPanelLines([parked()], width, PHASES, { flockOn: true, autoSpawn: false }).join("\n")));
  });

  it("the dashboard: every tab, an empty flock, no worktrees, the help and M", () => {
    loadEvents([]);
    recordEvent({ kind: "info", level: "info", child: "api", text: "api ← you: info" });
    for (const tab of TABS) if (tab !== "legend") sweep(tab, screen(tab));
    sweepScrolled("legend", screen("legend", { rows: 500 }));
    // The empty states live in these three; the help is the tab's keys and the same global block in every tab.
    for (const tab of ["children", "feed", "worktrees"] as const) sweep(`${tab}, empty`, screen(tab, { agents: [], worktrees: [] }));
    sweep("settings help", screen("settings", { help: true }));
    sweepScrolled("children help", screen("children", { help: true, rows: 500 }));
    sweep("M", screen("feed", { mark: true }));
    loadEvents([]);
  });

  it("the child card's next steps", () => {
    const steps: Array<[string, () => ProgressState["next"], ProgressState["phase"]]> = [
      ["failed", () => nextStep("failed", false, undefined, "model error: No API key for provider openai. Run /login and select OpenAI."), "failed"],
      ["done", () => nextStep("done"), "done"],
      ["parked", () => nextStep("reported", false, "parked", "Hold until the odds API ships"), "reported"],
      ["fixing", () => reviewCard({ phase: "fixing", text: "fixing rv-2 · 1 P0 4 P1" })!.next, "done"],
      ["reviewing", () => reviewCard({ phase: "reviewing", text: "reviewing rv-2" })!.next, "done"],
      ["block", () => reviewCard({ phase: "block", text: "BLOCK 1·P0" })!.next, "done"],
    ];
    for (const [kind, next, phase] of steps) sweep(`card ${kind}`, (width) => card(next, width, phase).join("\n"));
  });
});
