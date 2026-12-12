// QO-2 fixtures shared by quack-glyphs.test.ts and the layout sweep files (split so each file stays well under the
// suite's 60 s per-test timeout under load).
import { fixture, strip } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { setEmoji } from "../pi-extension/subagents/flair.ts";
import { panelLineBudget, renderFlockPanelLines } from "../pi-extension/subagents/panel.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";

export const NOW = 1_200_000;
export function at<T>(run: () => T): T {
  const real = Date.now;
  Date.now = () => NOW;
  try {
    return run();
  } finally {
    Date.now = real;
  }
}
export const WIDTHS = Array.from({ length: 171 }, (_, i) => 30 + i);

/** Eight children, one per state: working, asking you, ready to close, needs approval, interrupted, failed, idle, waiting. */
export function flock(): any[] {
  const agent = (i: number, name: string, extra: object = {}) => ({
    id: `c${i}`, name, task: "", agent: "worker", surface: `%9${i}`, startTime: NOW - 61_000, sessionFile: join(fixture.root, `qo2-${i}.jsonl`), interactive: true,
    statusState: createStatusState({ startTimeMs: NOW - 61_000 }), ...extra,
  });
  return [
    agent(1, "api", { activity: { lastText: "running the suite" } }),
    agent(2, "web", { questions: new Map([["q-2", { audience: "user", question: "Ship v1 or v2?" }]]) }),
    agent(3, "db", { persistent: true, lastReport: { re: "wo-1", status: "done", chip: "done", text: "Status: done" } }),
    agent(4, "ops"),
    agent(5, "docs"),
    agent(6, "cli"),
    agent(7, "ui"),
    agent(8, "sdk", { persistent: true, lastReport: { re: "wo-2", status: "partial", chip: "partial", text: "Status: partial" } }),
  ];
}
export const PHASES = new Map([["%91", "working"], ["%92", "question"], ["%93", "done"], ["%94", "approval"], ["%95", "interrupted"], ["%96", "failed"], ["%97", "ready"], ["%98", "reported"]]);
export const GOAL = { objective: "Ship odds v2", criteria: ["tests"], accepted: [true], status: "active", ticket: "ABC-1" } as any;

/** A layout read without its glyphs (emoji or plain), spacing and box fill: what must not change with emoji. */
const GLYPH_CHARS = /[\p{Extended_Pictographic}\u2800-\u28FF?◆●✓Ⅱ✗○◇◈◌◉↻!–⌂•◎]/gu;
export const skeleton = (lines: string[]) => lines.map((line) => strip(line).replace(GLYPH_CHARS, "").replace(/[\s─]+/g, " ").trim());
/** A structure emoji anywhere in `lines`. */
export const STRUCTURE = /[❓🛂📨📖📮🛌⏳🏁💤🛑🧊🍳🥚🙋👔🦉🆗🚫🩹🙈🦘🧢]/u;

/** `n` working children, each with an inline activity snippet. */
export function busy(n: number): any[] {
  return flock().slice(0, n).map((agent: any, i: number) => ({ ...agent, activity: { lastText: `step ${i + 1} of the plan is running now` } }));
}


/**
 * rv-24's sweep for `n` children: widths 30–200 × heights 10–40, every child busy (an inline snippet each) or one per
 * state; the emoji panel's layout is plain's (body read without glyphs), or it shows no structure emoji.
 */
export function layoutSweep(n: number) {
  // TG-3b: the telegram switch on the header too.
  const panel = { flockOn: true, autoSpawn: false, goal: GOAL, telegram: "on" } as any;
  const fleets = [busy, (count: number) => flock().slice(0, count)];
  // A height only sets the panel's line budget (panelLineBudget): one height per budget covers 10–40.
  const heights = [...new Map(Array.from({ length: 31 }, (_, i) => 10 + i).map((rows) => [panelLineBudget(rows), rows])).values()];
  let emoji = 0;
  for (const fleet of fleets) for (const rows of heights) for (const width of WIDTHS) {
    const on = at(() => renderFlockPanelLines(fleet(n), width, PHASES, panel, rows));
    setEmoji(false);
    const off = at(() => renderFlockPanelLines(fleet(n), width, PHASES, panel, rows));
    setEmoji(true);
    const body = (lines: string[]) => JSON.stringify(skeleton(lines.slice(1, -1)));
    if (!STRUCTURE.test(on.slice(1, -1).map(strip).join("\n"))) continue;
    emoji++;
    assert.ok(on.length === off.length && body(on) === body(off), `${n} children, ${width}×${rows}:\non:\n${on.map(strip).join("\n")}\noff:\n${off.map(strip).join("\n")}`);
  }
  assert.ok(emoji > 0);
}
