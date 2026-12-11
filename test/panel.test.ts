// panel.ts, renderers.ts and the dashboard: widget rows, flock panel, display helpers, frame.
import { createTestDir, restoreEnvVar, createMockExtensionApi, fakeTmux, queuedInbox, setEnv } from "./helpers.ts";
import assert from "node:assert/strict";
import { describe, it, before } from "node:test";
import { mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { visibleWidth } from "@earendil-works/pi-tui";
import { classifyStatus, createStatusState, observeStatus } from "../pi-extension/subagents/status.ts";
import { closedChildren, readNameRegistry, registerName, writeSubagentLoadout } from "../pi-extension/subagents/session.ts";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import * as paletteModule from "../pi-extension/subagents/palette.ts";
import { frameRow } from "../pi-extension/subagents/frame.ts";
import { renderFlockPanelLines, widgetTickMs, widgetState, widgetIcon, WIDGET_PHASE, formatStateCounts, widgetRowLabel, panelHeader, legendLines, widgetGlyph, dashboardView, refreshRecaps, closeFinishedChildren, sortWidgetRows } from "../pi-extension/subagents/panel.ts";
import { isWorktreeMerged } from "../pi-extension/subagents/worktree.ts";
import { formatTokens, contextWindowFor, formatContextUsage, formatUsageSegments } from "../pi-extension/subagents/renderers.ts";
import { live, runningSubagents } from "../pi-extension/subagents/state.ts";
import { sendUserMessage, steerSubagent, closeNote, userClosedNote, deliverPendingQuestion, deliverPendingReport, setOrderState, handleOccupiedSpawn, childOrders } from "../pi-extension/subagents/orders.ts";
import { childPaneLabel } from "../pi-extension/subagents/launch.ts";
import { completionMessage } from "../pi-extension/subagents/watch.ts";
import { setTranscriptMode } from "../pi-extension/subagents/transcript.ts";
import { statusConfig as transcriptConfig } from "../pi-extension/subagents/state.ts";

// These tests check the full boxes: transcript full, also in each session they start. The compact lines: transcript.test.ts.
before(() => {
  transcriptConfig.flockDefaults.transcript = "full";
  setTranscriptMode("full");
});

describe("subagent status renderer", () => {
  function createTheme() {
    return {
      fg(_color: string, text: string) {
        return text;
      },
      bg(_color: string, text: string) {
        return text;
      },
      bold(text: string) {
        return text;
      },
    };
  }

  it("renders only capped lines plus overflow", () => {
    const { api, registeredMessageRenderers } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    const rendererEntry = registeredMessageRenderers.find((entry) => entry.name === "subagent_status");
    assert.ok(rendererEntry, "expected subagent_status renderer to be registered");

    const visibleLines = [
      "Worker running 5m, active (bash 2m).",
      "Scout running 3m, waiting 1m.",
      "Reviewer running 2m, active (streaming 30s).",
      "Planner running 4m, waiting 2m.",
    ];
    const rendered = rendererEntry.renderer(
      {
        customType: "subagent_status",
        content: "Subagent status:\n• Worker running 5m, active (bash 2m).",
        details: {
          lines: visibleLines,
          overflow: 2,
        },
      },
      { expanded: true },
      createTheme(),
    );
    const output = rendered.render(80).join("\n");

    assert.match(output, /Subagent status/);
    for (const line of visibleLines) {
      assert.match(output, new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }
    assert.match(output, /\+2 more running\./);
  });

  it("stays within narrow widths", () => {
    const { api, registeredMessageRenderers } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    const rendererEntry = registeredMessageRenderers.find((entry) => entry.name === "subagent_status");
    assert.ok(rendererEntry, "expected subagent_status renderer to be registered");

    const rendered = rendererEntry.renderer(
      {
        customType: "subagent_status",
        content: "Subagent status:\n• Worker running 5m, active (bash 2m).",
        details: { lines: ["Worker running 5m, active (bash 2m)."], overflow: 0 },
      },
      { expanded: true },
      createTheme(),
    );

    for (const width of [4, 5, 6]) {
      for (const line of rendered.render(width)) {
        assert.ok(
          visibleWidth(line) <= width,
          `expected line width <= ${width}, got ${visibleWidth(line)} for ${JSON.stringify(line)}`,
        );
      }
    }
  });
});

describe("subagents widget rendering", () => {
  it("keeps repo rows to one line: no checkout path, no repo profile name", () => {
    const lines = renderFlockPanelLines([{
      id: "repo-1", name: "orders", task: "", agent: "repo", cwd: "/tmp/repos/orders",
      surface: "%36", startTime: Date.now(), sessionFile: "orders.jsonl", interactive: true,
      statusState: createStatusState({ startTimeMs: Date.now() }),
    }], 120);
    assert.doesNotMatch(lines[1], /\/tmp\/repos\/orders/);
    assert.doesNotMatch(lines[1], /\(repo\)/);
  });

  it("keeps every rendered line within a very narrow width", () => {

    const originalNow = Date.now;
    Date.now = () => 1_000_000;
    try {
      const lines = renderFlockPanelLines([
        {
          id: "a1",
          name: "A",
          task: "",
          surface: "s1",
          startTime: 1_000_000 - 13_000,
          sessionFile: "sess1",
          statusState: createStatusState({ startTimeMs: 1_000_000 - 13_000 }),
        },
        {
          id: "a2",
          name: "B",
          task: "",
          surface: "s2",
          startTime: 1_000_000 - 21_000,
          sessionFile: "sess2",
          statusState: createStatusState({ startTimeMs: 1_000_000 - 21_000 }),
        },
        {
          id: "a3",
          name: "C",
          task: "",
          surface: "s3",
          startTime: 1_000_000 - 27_000,
          sessionFile: "sess3",
          statusState: createStatusState({ startTimeMs: 1_000_000 - 27_000 }),
        },
      ], 16);

      // Too narrow for status on the same row: each child gets a detail line.
      assert.equal(lines.length, 2 + 3 * 2);
      assert.ok(lines.every((line: string) => visibleWidth(line) === 16));
    } finally {
      Date.now = originalNow;
    }
  });

  const child = (i: number, now: number, observe?: Parameters<typeof observeStatus>[1]) => {
    const base = createStatusState({ startTimeMs: now - 30_000 });
    return {
      id: `c${i}`, name: `child-number-${i}`, task: "", agent: "worker", surface: `s${i}`,
      startTime: now - 30_000, sessionFile: `sess${i}`, interactive: false,
      statusState: observe ? observeStatus(base, observe, now - 1000) : base,
    };
  };
  const activeTool = (now: number) => ({ snapshot: "present", updatedAt: now - 1000, sequence: 1, phase: "active", active: true, activeScope: "tool", activeSince: now - 5000, latestEvent: "tool_execution_start", activityLabel: "bash" }) as const;

  it("shows state counts in the header and moves status to a detail line when narrow", () => {
    const now = 1_200_000; // spinner frame 0
    const originalNow = Date.now;
    Date.now = () => now;
    try {
      const agents = [child(1, now, activeTool(now)), child(2, now)];
      const lines = renderFlockPanelLines(agents, 50);
      const plain = lines.map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, ""));
      // Word counts (without the name) from 66 columns, glyph counts (with it) below.
      assert.match(renderFlockPanelLines(agents, 65)[0].replace(/\x1b\[[0-9;]*m/g, ""), /^╭ 🦆·{0,2} ● flock {0,2} · 1⠋ 1◌ ─+ ○ autospawn/);
      assert.match(renderFlockPanelLines(agents, 66)[0].replace(/\x1b\[[0-9;]*m/g, ""), /1 working · 1 starting/);
      assert.match(plain[1], /⠋ 00:30  child-number-1/);
      assert.match(plain[2], /↳ working · bash 5s/);
      assert.ok(lines.every((line: string) => visibleWidth(line) === 50));
    } finally {
      Date.now = originalNow;
    }
  });

  it("collapses to one line per child beyond six and caps height with many children", () => {
    const now = 1_000_000;
    const originalNow = Date.now;
    Date.now = () => now;
    try {
      for (const width of [24, 60, 200]) {
        const seven = renderFlockPanelLines(Array.from({ length: 7 }, (_, i) => child(i, now, activeTool(now))), width);
        assert.equal(seven.length, 7 + 2);
        const many = Array.from({ length: 30 }, (_, i) => child(i, now, activeTool(now)));
        many[29] = { ...child(29, now), statusState: { ...createStatusState({ startTimeMs: 0 }), firstObservationAtMs: 0 } };
        const lines = renderFlockPanelLines(many, width);
        assert.equal(lines.length, 10, "the panel's line budget, frame included");
        assert.ok(lines.every((line: string) => visibleWidth(line) <= width), `width ${width}`);
        const plain = lines.map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, ""));
        if (width < 60) continue;
        assert.match(plain[1], /✗ 00:30  child-number-29/, "stalled child stays visible");
        assert.match(plain[8], /^│ \+23 more · 23 working · \/flock +│$/);
      }
    } finally {
      Date.now = originalNow;
    }
  });

  it("maps child phases to rows: done is a calm ready-to-close row sorted last, question/review pulse", () => {
    const now = 1_200_000;
    const originalNow = Date.now;
    Date.now = () => now;
    try {
      const agents = [child(1, now), child(2, now, activeTool(now)), child(3, now), child(4, now), { ...child(5, now), merged: true }];
      const phases = new Map([["s1", "done"], ["s3", "question"], ["s4", "reported"]]);
      const at = (t: number, width = 80) => { Date.now = () => t; return renderFlockPanelLines(agents, width, phases).map((l: string) => l.replace(/\x1b\[[0-9;]*m/g, "")); };
      const plain = at(now);
      assert.match(at(now, 125)[0], /1 working · 1 asking · 1 waiting for next step · 2 ready to close/);
      assert.match(plain[1], /child-number-2 .* working · bash 5s/);
      assert.match(plain[2], /\? .*child-number-3 .* asking/);
      assert.match(plain[3], /● .*child-number-4 .* waiting for next step/);
      assert.match(plain[4], /^│   ↳ ✋ reported, the lead didn't reply · \/fl → m order · c close · f pane · …│$/);
      assert.match(plain[5], /✓ .*child-number-1 .* ready to close · \/flock → c to close │/);
      // Too wide for one line at 80 columns: the status moves to its own line.
      assert.match(plain[6], /✓ .*child-number-5 \(worker\) +│$/);
      assert.match(plain[7], /^│   ↳ ready to close · merged · \/flock → c to close +│$/);
      // No question for the user: the report is the most urgent next step.
      assert.match(plain[8], /^╰ ✋ child-number-4 reported — the lead didn't reply · \/fl: m order · c close …╯$/);
      const raw = (t: number) => { Date.now = () => t; return renderFlockPanelLines(agents, 80, phases); };
      assert.notEqual(raw(now)[3], raw(now + 500)[3], "review pulses");
      assert.equal(raw(now)[5], raw(now + 500)[5], "ready to close is calm");
    } finally {
      Date.now = originalNow;
    }
  });

  it("names failed and stalled children in the panel hint, after reviews and before closes (UX-3)", () => {
    const now = 1_200_000;
    const originalNow = Date.now;
    Date.now = () => now;
    try {
      const hint = (agents: any[], phases: Map<string, string>) => renderFlockPanelLines(agents, 80, phases).map((l: string) => l.replace(/\x1b\[[0-9;]*m/g, "")).at(-1);
      const stalled = { ...child(3, now), statusState: { ...createStatusState({ startTimeMs: 0 }), firstObservationAtMs: 0 } };
      assert.match(hint([child(1, now), child(2, now)], new Map([["s1", "done"], ["s2", "failed"]])), /^╰ ✗ child-number-2 failed · \/flock then p ─+╯$/);
      assert.match(hint([child(1, now), stalled], new Map([["s1", "done"]])), /^╰ ✗ child-number-3 is stalled · \/flock then p ─+╯$/);
      assert.match(hint([child(1, now), child(2, now)], new Map([["s1", "reported"], ["s2", "failed"]])), /^╰ ✋ child-number-1 reported — the lead didn't reply · \/fl: m order · c close …╯$/);
    } finally {
      Date.now = originalNow;
    }
  });

  it("colours glyph, label, order tag and header count by state; the name stays bold in its badge colour", () => {
    const now = 1_200_000; // pulse off phase (floor(now / 700) is even)
    const originalNow = Date.now;
    Date.now = () => now;
    const saved = process.env.PI_FLOCK_REDUCED_MOTION;
    delete process.env.PI_FLOCK_REDUCED_MOTION;
    try {
      const { PALETTE } = paletteModule;
      const at = (i: number, phase: string) => ({ ...child(i, now), surface: `%${i}`, orders: new Map([[`wo-${i}`, { state: "accepted" }]]) , phase });
      const agents = [at(1, "question"), at(2, "failed"), at(3, "done"), at(4, "interrupted"), at(5, "reported")];
      const phases = new Map(agents.map((a) => [a.surface, a.phase]));
      const lines: string[] = renderFlockPanelLines(agents, 140, phases);
      const expect = { 1: ["question", "?", "asking"], 2: ["failed", "✗", "failed"], 3: ["done", "✓", "ready to close"], 4: ["interrupted", "Ⅱ", "interrupted"], 5: ["reported", "●", "waiting for next step"] } as const;
      for (const [i, [phase, glyph, label]] of Object.entries(expect)) {
        const row = lines.find((line) => line.includes(`child-number-${i}`))!;
        const color = PALETTE[phase].ansi;
        assert.ok(row.includes(`${color}${glyph}\x1b[0m`), `${phase} glyph`);
        assert.ok(row.includes(`${color} ${label}`), `${phase} label`);
        assert.ok(row.includes(`${color}order ${i}\x1b[0m`), `${phase} order tag`);
        assert.ok(row.includes(`\x1b[1m\x1b[38;5;`) && row.includes(`◆${i} child-number-${i}\x1b[0m`), "bold badge-coloured name");
        assert.ok(lines[0].includes(`${color}1 ${label === "asking" ? "asking" : label}`), `${phase} header count`);
      }
    } finally {
      Date.now = originalNow;
      restoreEnvVar("PI_FLOCK_REDUCED_MOTION", saved);
    }
  });

  it("UX2-07: a tool silent for 5 min says so and points to p, and stays working, not stalled", () => {
    const now = 1_200_000;
    const originalNow = Date.now;
    Date.now = () => now;
    try {
      const quiet = (silentMs: number, i: number) => child(i, now, { ...activeTool(now), updatedAt: now - silentMs, activeSince: now - silentMs });
      const phases = new Map([["s1", "working"], ["s2", "working"]]);
      const lines = renderFlockPanelLines([quiet(6 * 60_000, 1), quiet(5 * 60_000 - 1000, 2)], 100, phases)
        .map((l: string) => l.replace(/\x1b\[[0-9;]*m/g, ""));
      assert.match(lines[1], /^│ 1› ⠋ 00:30  child-number-1 \(worker\) +working · bash 6m silent · \/flock → p │$/, lines.join("\n"));
      assert.match(lines[2], /child-number-2 \(worker\) +working · bash 4m │$/);
      assert.match(lines[0], /2 working/, "not counted as stalled or failed");
      assert.match(lines.at(-1)!, /\/fl to open the dashboard/);
    } finally {
      Date.now = originalNow;
    }
  });

  it("shows the latest assistant text inline when it fits, else as the detail line, unless a tool runs", () => {
    const now = 1_200_000;
    const originalNow = Date.now;
    Date.now = () => now;
    try {
      const talking = { ...child(1, now), activity: { toolActive: false, lastText: "Rebasing on main now" } };
      const tooling = { ...child(2, now, activeTool(now)), activity: { toolActive: true, lastText: "hidden while bash runs" } };
      const plain = (width: number) => renderFlockPanelLines([talking, tooling], width, new Map())
        .map((l: string) => l.replace(/\x1b\[[0-9;]*m/g, ""));
      const wide = plain(100);
      assert.match(wide[1], /child-number-1 \(worker\) ↳ Rebasing on main now +starting… │/);
      assert.match(wide[2], /child-number-2/);
      assert.doesNotMatch(wide.join("\n"), /hidden while bash runs/);
      assert.equal(wide.length, 4);
      const medium = plain(60);
      assert.match(medium[1], /child-number-1 .* starting/);
      assert.match(medium[2], /↳ Rebasing on main now/);
      assert.equal(medium.length, 5);
      const narrow = plain(44);
      assert.match(narrow[2], /↳ starting… Rebasing on m/);
      assert.ok(narrow.every((l: string) => visibleWidth(l) === 44));
    } finally {
      Date.now = originalNow;
    }
  });

  it("keeps ready rows last and leads with attention rows only when overflowing", () => {
    const rows = ["ready", "active", "stalled", "waiting"].map((state) => ({ state }));
    assert.deepEqual(sortWidgetRows(rows, false).map((r: any) => r.state), ["active", "stalled", "waiting", "ready"]);
    assert.deepEqual(sortWidgetRows(rows, true).map((r: any) => r.state), ["stalled", "active", "waiting", "ready"]);
    assert.equal(widgetTickMs(["ready", "waiting"]), 1000);
    const snapshot = classifyStatus(createStatusState({ startTimeMs: 0 }), 1);
    assert.equal(widgetState(snapshot, "working", true), "working", "merged but still working is not ready");
    assert.equal(widgetState(snapshot, "ready", true), "ready");
    assert.equal(widgetState(snapshot, undefined, true), "ready");
  });

  describe("isWorktreeMerged", () => {
    const fakeGit = (o: { status?: string; head?: string; reflog?: string; ancestor?: boolean }) => {
      const calls: string[] = [];
      const git = async (cwd: string, args: string[]) => {
        calls.push(`${cwd} ${args.join(" ")}`);
        if (args[0] === "status") return o.status ?? "";
        if (args[0] === "rev-parse") return `${o.head ?? "h2"}\n`;
        if (args[0] === "reflog") return o.reflog ?? "h2\nh1\n";
        if (args[0] === "merge-base") { if (o.ancestor === false) throw new Error("exit 1"); return ""; }
        throw new Error(`unexpected ${args}`);
      };
      return { git, calls };
    };
    const merged = (o: Parameters<typeof fakeGit>[0]) => isWorktreeMerged("/wt", "/src", fakeGit(o).git);

    it("is merged when new commits are in the source HEAD and only a node_modules symlink is untracked", async () => {
      const { git, calls } = fakeGit({ status: "?? node_modules\n" });
      assert.equal(await isWorktreeMerged("/wt", "/src", git), true);
      assert.ok(calls.includes("/src merge-base --is-ancestor h2 HEAD"));
    });

    it("is not merged when dirty, unmerged, without new commits, or on git errors", async () => {
      assert.equal(await merged({ status: " M a.ts\n" }), false);
      assert.equal(await merged({ status: "?? node_modules/\n" }), false);
      assert.equal(await merged({ ancestor: false }), false);
      assert.equal(await merged({ reflog: "h2\n" }), false);
      assert.equal(await merged({ reflog: "" }), false);
      assert.equal(await isWorktreeMerged("/wt", "/src", async () => { throw new Error("no git"); }), false);
    });
  });

  it("truncates the right-hand status instead of overflowing when it alone is too wide", () => {

    const line = frameRow(" A ", " 999 msgs (999.9KB) ", 16);
    assert.equal(visibleWidth(line), 16);
  });

  it("handles ultra-narrow widths without exceeding the width contract", () => {

    const widths = [0, 1, 2];
    for (const width of widths) {
      const startTime = Date.now() - 5_000;
      const lines = renderFlockPanelLines([
        {
          id: "a1",
          name: "A",
          task: "",
          surface: "s1",
          startTime,
          sessionFile: "sess1",
          statusState: createStatusState({ startTimeMs: startTime }),
        },
      ], width);

      for (const line of lines) {
        assert.ok(
          visibleWidth(line) <= width,
          `expected line width <= ${width}, got ${visibleWidth(line)} for ${JSON.stringify(line)}`,
        );
      }
    }
  });
});

describe("subagent display helpers", () => {

  describe("formatTokens", () => {
    it("renders raw counts below 1k, 1 decimal below 10k, rounded k above", () => {
      assert.equal(formatTokens(850), "850");
      assert.equal(formatTokens(3200), "3.2k");
      assert.equal(formatTokens(45000), "45k");
    });
  });

  describe("contextWindowFor", () => {
    // 17: a fake of Pi's ctx.modelRegistry, keyed `provider/id`.
    const registry = (models: Record<string, number>) => ({
      lookups: [] as string[],
      find(provider: string, id: string) {
        this.lookups.push(`${provider}/${id}`);
        const contextWindow = models[`${provider}/${id}`];
        return contextWindow ? { contextWindow } : undefined;
      },
    });

    it("takes the window from the model registry for the child's provider/model", () => {
      const models = registry({ "github-copilot/claude-opus-5.5": 128_000, "acme/house-model": 64_000 });
      // The registry beats the family guess (claude → 200k) and knows models the guess doesn't.
      assert.equal(contextWindowFor("github-copilot", "claude-opus-5.5", models), 128_000);
      assert.equal(contextWindowFor("acme", "house-model", models), 64_000);
      assert.deepEqual(models.lookups, ["github-copilot/claude-opus-5.5", "acme/house-model"]);
      assert.equal(formatContextUsage(32_000, contextWindowFor("acme", "house-model", models)), "50.0%/64k");
    });

    it("falls back to the family guess when the registry has no entry, no provider or fails", () => {
      const models = registry({});
      assert.equal(contextWindowFor("anthropic", "claude-sonnet-4-6", models), 200_000);
      assert.equal(contextWindowFor("google", "gemini-2.5-pro", models), 1_000_000);
      assert.equal(contextWindowFor("acme", "some-unknown-model", models), undefined);
      // Stats saved before item 17 carry no provider: no lookup.
      assert.equal(contextWindowFor(undefined, "claude-sonnet-4-6", models), 200_000);
      assert.equal(models.lookups.length, 3);
      assert.equal(contextWindowFor("anthropic", "claude-sonnet-4-6", { find() { throw new Error("registry gone"); } }), 200_000);
      assert.equal(contextWindowFor("anthropic", "claude-sonnet-4-6"), 200_000);
      assert.equal(contextWindowFor("anthropic", null, models), undefined);
    });
  });

  describe("formatContextUsage", () => {
    it("shows a percent gauge when the window is known", () => {
      assert.equal(formatContextUsage(36_000, 200_000), "18.0%/200k");
      assert.equal(formatContextUsage(500_000, 1_000_000), "50.0%/1.0M");
    });

    it("falls back to a window-less ctx label when unknown", () => {
      assert.equal(formatContextUsage(37_000, undefined), "37k ctx");
    });
  });

  describe("formatUsageSegments", () => {
    it("emits arrow/cache/cost segments, skipping zero fields", () => {
      const segs = formatUsageSegments({
        model: "claude-sonnet-4-6",
        toolCount: 3,
        inputTokens: 3200,
        outputTokens: 890,
        cacheReadTokens: 45000,
        cacheWriteTokens: 0,
        contextTokens: 7000,
        cost: 0.042,
      });
      assert.deepEqual(segs, ["↑3.2k", "↓890", "R45k", "$0.042"]);
    });

    it("returns an empty list when there is no usage", () => {
      assert.deepEqual(
        formatUsageSegments({
          model: null,
          toolCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          contextTokens: 0,
          cost: 0,
        }),
        [],
      );
    });
  });

  describe("widgetIcon", () => {
    const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

    it("spins a braille frame chosen by time for active and working children", () => {
      assert.equal(strip(widgetIcon("active", 0)), "⠋");
      assert.equal(strip(widgetIcon("active", 120)), "⠙");
      assert.equal(strip(widgetIcon("working", 239)), "⠙");
      assert.equal(strip(widgetIcon("active", 1200)), "⠋"); // 10 frames wrap
    });

    it("uses distinct static glyphs for waiting, starting, stalled and asking", () => {
      assert.equal(strip(widgetIcon("waiting", 0)), "○");
      assert.equal(strip(widgetIcon("starting", 0)), "◌");
      assert.equal(strip(widgetIcon("stalled", 0)), "✗");
      assert.equal(strip(widgetIcon("asking", 0)), "?");
    });

    it("pulses question and review between their colour and bold-inverse; failed and done stay steady", () => {
      const { PALETTE, PULSE } = { PALETTE: paletteModule.PALETTE, PULSE: 700 };
      for (const [state, phase] of [["asking", "question"], ["approval", "approval"], ["reported", "reported"]] as const) {
        assert.equal(widgetIcon(state, 0, false), `${PALETTE[phase].ansi}${strip(widgetIcon(state, 0))}\x1b[0m`);
        assert.ok(widgetIcon(state, PULSE, false).startsWith(`\x1b[1;7m${PALETTE[phase].ansi}`));
        assert.equal(widgetIcon(state, PULSE * 2, false), widgetIcon(state, 0, false));
      }
      for (const state of ["stalled", "failed", "ready", "waiting"]) {
        assert.equal(widgetIcon(state, 0, false), widgetIcon(state, PULSE, false), state);
      }
    });

    it("paints every widget state in its palette colour", () => {
      const expected: Record<string, string> = {
        active: "working", working: "working", asking: "question", approval: "approval", reported: "reported", leadReading: "reported", nextQueued: "reported", parked: "reported", reportedLocal: "reported", waiting: "ready",
        idle: "ready", starting: "ready", interrupted: "interrupted", stalled: "failed", failed: "failed", ready: "done", unmerged: "done",
      };
      assert.deepEqual(WIDGET_PHASE, expected);
      // RX-1: the lead reading a report and a queued next order have colours of their own.
      const own: Record<string, string> = { leadReading: paletteModule.REPORTED_PALETTE.reading.ansi, nextQueued: paletteModule.REPORTED_PALETTE.queued.ansi, parked: paletteModule.PALETTE.ready.ansi };
      for (const [state, phase] of Object.entries(expected)) {
        assert.ok(widgetIcon(state, 0, false).startsWith(own[state] ?? paletteModule.PALETTE[phase as keyof typeof paletteModule.PALETTE].ansi), state);
      }
    });

    it("reduced motion: static glyphs, no pulse, no fast tick", () => {
      assert.equal(strip(widgetIcon("active", 0, true)), "◉");
      assert.equal(widgetIcon("active", 0, true), widgetIcon("active", 120, true));
      assert.equal(widgetIcon("asking", 0, true), widgetIcon("asking", 700, true));
      assert.equal(widgetTickMs(["active", "asking"], true), 1000);
      assert.equal(widgetTickMs([], true), null);
    });
  });

  describe("widget ticking and header", () => {
    it("ticks fast only while some row animates and not at all without children", () => {
      assert.equal(widgetTickMs([]), null);
      assert.equal(widgetTickMs(["waiting", "starting"]), 1000);
      assert.equal(widgetTickMs(["waiting", "active"]), 120);
      assert.equal(widgetTickMs(["stalled", "failed"]), 1000, "failed rows are steady");
      assert.equal(widgetTickMs(["asking"]), 120);
    });

    it("counts children per state in a fixed order", () => {
      assert.equal(formatStateCounts(["waiting", "active", "stalled", "active", "asking"]), "2 working · 1 asking · 1 idle · 1 stalled");
      assert.equal(formatStateCounts([]), "");
    });

    it("shows asking only from the published question phase", () => {
      const state = createStatusState({ startTimeMs: 0 });
      const asking = observeStatus(state, { snapshot: "present", updatedAt: 10, sequence: 1, phase: "waiting", active: false, waitingSince: 10, latestEvent: "ask_question" }, 10);
      const snapshot = classifyStatus(asking, 20);
      assert.equal(widgetState(snapshot), "waiting");
      assert.match(widgetRowLabel("asking", snapshot), /^ asking/);
      assert.equal(widgetState(snapshot, "working"), "working");
      assert.equal(widgetState(classifyStatus(state, 20), "question"), "asking");
    });

    it("drops the name, abbreviates counts to glyphs, then drops the goal badge, before truncating; never shows the objective", () => {
      const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
      const states = ["waiting", "asking", "waiting", "stalled", "ready"];
      const panel = { flockOn: true, autoSpawn: false, goal: { objective: "Ship the odds-api v2 contract", criteria: [], status: "active" } };
      const header = (width: number) => strip(panelHeader(states, width, 0, panel));
      assert.match(header(140), /^╭ 🦆 ● flock · ◎ goal active · 1 asking · 2 idle · 1 stalled · 1 ready to close ─+ ○ autospawn \| ○ autoclose \| review off ╮$/);
      assert.match(header(115), /^╭ ◎ goal active · 1 asking · 2 idle · 1 stalled · 1 ready to close ─+ ○ autospawn \| ○ autoclose \| review off ╮$/);
      assert.match(header(95), /^╭ 🦆 ● flock · ◎ goal active · 1\? 2○ 1✗ 1✓ ─+ ○ autospawn \| ○ autoclose \| review off ╮$/);
      assert.match(header(75), /^╭ 🦆 ● flock · 1\? 2○ 1✗ 1✓ ─+ ○ autospawn \| ○ autoclose \| review off ╮$/);
      assert.match(header(60), /^╭ 1\? 2○ 1✗ 1✓ ─+ ○ autospawn \| ○ autoclose \| review off ╮$/);
      // HL-2: the objective is in no header at any width.
      for (let width = 3; width <= 300; width++) assert.doesNotMatch(header(width), /Ship|odds/, `${width}`);
      for (const width of [140, 115, 95, 75, 60, 24, 12, 3]) assert.equal(visibleWidth(panelHeader(states, width, 0, panel)), width);
    });
  });
});

it("prefers the published phase over activity data; activity only flags a stall", () => {
  const start = createStatusState({ startTimeMs: 0 });
  const waiting = classifyStatus(observeStatus(start, { snapshot: "present", updatedAt: 10, sequence: 1, phase: "waiting", active: false, waitingSince: 10, latestEvent: "agent_end" }, 10), 20);
  const active = classifyStatus(observeStatus(start, { snapshot: "present", updatedAt: 10, sequence: 1, phase: "active", active: true, activeScope: "tool", activeSince: 5, latestEvent: "tool_execution_start", activityLabel: "bash" }, 10), 20);
  const stalled = classifyStatus(start, 61_000); // no activity snapshot for over a minute
  assert.equal(waiting.kind, "waiting");
  assert.equal(active.kind, "active");
  assert.equal(stalled.kind, "stalled");
  // Working phase: blue even between events; the tool label still shows; a stall turns it red.
  assert.equal(widgetState(waiting, "working"), "working");
  assert.equal(widgetRowLabel("working", waiting), " working ");
  assert.equal(widgetState(active, "working"), "active");
  assert.equal(widgetState(stalled, "working"), "stalled");
  // Idle phase is grey idle whatever the activity says; other phases ignore a stall.
  for (const snap of [waiting, active, stalled]) {
    assert.equal(widgetState(snap, "ready"), "idle");
    assert.equal(widgetState(snap, "reported"), "reported");
  }
  // No phase (older children): the activity file decides, including stalled.
  assert.equal(widgetState(stalled), "stalled");
  assert.equal(widgetState(waiting), "waiting");
});

it("uses one glyph set from the palette in the widget, legend and child card", () => {
  const { PALETTE } = paletteModule;
  assert.deepEqual(Object.fromEntries(Object.entries(PALETTE).map(([phase, swatch]) => [phase, swatch.glyph])),
    { working: "◉", question: "?", approval: "◆", reported: "●", done: "✓", interrupted: "Ⅱ", failed: "✗", ready: "○" });
  const legend = legendLines().map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, ""));
  for (const [phase, swatch] of Object.entries(PALETTE)) assert.ok(legend.some((line: string) => line.startsWith(`${swatch.glyph} ${swatch.word}`)), phase);
  assert.equal(widgetGlyph("active", 0, false), "⠋", "working spins while motion is on");
});

it("says one word per state on the panel, legend, child card and border (UX-8)", async () => {
  const { PALETTE } = paletteModule;
  assert.deepEqual(Object.fromEntries(Object.entries(PALETTE).map(([phase, swatch]) => [phase, swatch.word])),
    { working: "working", question: "asking", approval: "needs approval", reported: "reported", done: "ready to close", interrupted: "interrupted", failed: "failed", ready: "idle" });
  // Activity-only states share their phase's word: active is working, waiting is idle.
  assert.equal(formatStateCounts(["active", "working", "waiting", "idle", "starting"]), "2 working · 2 idle · 1 starting");
});

describe("flock panel and dashboard in the lead (U-3)", () => {
  const runningMap = runningSubagents as Map<string, any>;
  const strip = (lines: string[]) => lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
  const on = { flockOn: true, autoSpawn: false };
  const goal = { objective: "Ship odds-api v2 contract", criteria: ["provider tests", "consumer tests"], status: "active" };
  /** A spawned child, registered in its lead's name registry as spawn does. */
  const makeChild = (dir: string, name: string, surface: string, extra: any = {}) => {
    const child = {
      id: name, name, agent: "repo", task: "", surface, startTime: 1_000_000 - 30_000, interactive: true, persistent: true,
      sessionFile: join(dir, `${name}.jsonl`), registryDir: join(dir, "artifacts"),
      statusState: createStatusState({ startTimeMs: 1_000_000 - 1000 }),
      ...extra,
    };
    if (child.registryDir && !readNameRegistry(child.registryDir)[name]) registerName(child.registryDir, name, { sessionFile: child.sessionFile, sessionId: null });
    return child;
  };

  /** Fake tmux, no TMUX_PANE and a fixed clock, so nothing touches real panes. */
  function withLead(run: (dir: string) => Promise<void> | void) {
    return async () => {
      const tmux = fakeTmux({ pane: null, script: () => "exit 0" });
      const { dir } = tmux;
      const prev = { now: Date.now, motion: process.env.PI_FLOCK_REDUCED_MOTION };
      delete process.env.PI_FLOCK_REDUCED_MOTION;
      Date.now = () => 1_000_000;
      try {
        await run(dir);
      } finally {
        runningMap.clear();
        Date.now = prev.now;
        tmux.restore();
        restoreEnvVar("PI_FLOCK_REDUCED_MOTION", prev.motion);
      }
    };
  }

  it("is one line with no children and no goal, one dim line with flock mode off", () => {
    assert.deepEqual(strip(renderFlockPanelLines([], 100, new Map(), on)), ["🦆 ● flock · no children · ○ autospawn | ○ autoclose | review off · /fl"]);
    assert.deepEqual(strip(renderFlockPanelLines([], 100, new Map(), { flockOn: true, autoSpawn: true })), ["🦆 ● flock · no children · ● autospawn | ○ autoclose | review off · /fl"]);
    const all = { flockOn: true, autoSpawn: true, autoClose: true, reviewMode: "auto", reviewRounds: 1 };
    assert.deepEqual(strip(renderFlockPanelLines([], 100, new Map(), all)), ["🦆 ● flock · no children · ● autospawn | ● autoclose | review auto ×1 · /fl"]);
    assert.equal(strip(renderFlockPanelLines([], 60, new Map(), all))[0], "🦆 ● flock · no children · ● autospawn | ● autoclose | revi…");
    const off = renderFlockPanelLines([makeChild("/tmp", "api", "%1")], 100, new Map(), { flockOn: false, autoSpawn: false });
    assert.deepEqual(strip(off), ["🦆 ○ flock · /fl"]);
    assert.ok(off[0].startsWith(paletteModule.PALETTE.ready.ansi), "dim");
    assert.equal(strip(renderFlockPanelLines([], 20, new Map(), on))[0], "🦆 ● flock · no chi…");
  });

  it("shows the goal badge and a goal line with the check count, with or without children", withLead(() => {
    const lines = strip(renderFlockPanelLines([], 91, new Map(), { ...on, goal }));
    assert.equal(lines.length, 3);
    assert.match(lines[0], /^╭ 🦆 ● flock · ◎ goal active · no children ─+ ○ autospawn \| ○ autoclose \| review off ╮$/);
    assert.match(strip(renderFlockPanelLines([], 120, new Map(), { ...on, goal }))[0], /^╭ 🦆 ● flock · ◎ goal active · no children ─+ ○ autospawn \| ○ autoclose \| review off ╮$/);
    assert.match(lines[1], /^│ ◎ Ship odds-api v2 contract · 0\/2 checks +│$/, "an old session without accepted states shows 0/total");
    assert.match(lines[2], /^╰ \/fl to open the dashboard ─+╯$/);
    const paused = strip(renderFlockPanelLines([], 120, new Map(), { ...on, goal: { ...goal, status: "paused" } }));
    assert.match(paused[0], /^╭ 🦆 ● flock · Ⅱ goal paused · no children ─/);
    assert.match(strip(renderFlockPanelLines([], 120, new Map(), { ...on, goal: { ...goal, status: "complete" } }))[0], /· ✓ goal done · no children/);
    // A long objective keeps the count.
    const long = strip(renderFlockPanelLines([], 40, new Map(), { ...on, goal: { ...goal, objective: "x".repeat(100) } }));
    assert.match(long[1], /^│ ◎ x+… · 0\/2 checks │$/);
    const accepted = strip(renderFlockPanelLines([], 80, new Map(), { ...on, goal: { ...goal, accepted: [false, true] } }));
    assert.match(accepted[1], /^│ ◎ Ship odds-api v2 contract · 1\/2 checks +│$/);
    const none = strip(renderFlockPanelLines([], 80, new Map(), { ...on, goal: { ...goal, criteria: [] } }));
    assert.match(none[1], /^│ ◎ Ship odds-api v2 contract · no checks +│$/);
  }));

  it("shows the lead's recap as one row under the goal, dim under the one-line panel, never with flock off", withLead((dir) => {
    const recap = { text: "Contract merged;\n next: consumer tests", timestamp: new Date(1_000_000 - 3 * 60_000).toISOString() };
    // No children, no goal: the one-line panel and one dim, unframed recap line under it.
    const bare = renderFlockPanelLines([], 100, new Map(), { ...on, recap });
    assert.deepEqual(strip(bare), ["🦆 ● flock · no children · ○ autospawn | ○ autoclose | review off · /fl", "↳ recap · 3m: Contract merged; next: consumer tests"]);
    assert.ok(bare[1].startsWith(paletteModule.PALETTE.ready.ansi), "dim");
    assert.equal(strip(renderFlockPanelLines([], 30, new Map(), { ...on, recap }))[1], "↳ recap · 3m: Contract merged…");
    assert.equal(strip(renderFlockPanelLines([], 100, new Map(), { ...on, recap: { ...recap, timestamp: new Date(1_000_000 - 10_000).toISOString() } }))[1], "↳ recap · <1m: Contract merged; next: consumer tests");
    // Flock off: the one dim line only.
    assert.deepEqual(strip(renderFlockPanelLines([], 100, new Map(), { flockOn: false, autoSpawn: false, recap })), ["🦆 ○ flock · /fl"]);
    // Framed: right under the goal line, cut to one line.
    const api = makeChild(dir, "api", "%5");
    const framed = strip(renderFlockPanelLines([api], 60, new Map([["%5", "working"]]), { ...on, goal, recap: { ...recap, text: "x ".repeat(80) } }));
    assert.equal(framed.length, 5);
    assert.match(framed[1], /◎ Ship odds-api v2 contract/);
    assert.match(framed[2], /^│ ↳ recap · 3m: (x )+x?…│$/);
    assert.ok(framed.every((line) => visibleWidth(line) === 60));
    assert.match(framed[3], /◆5 api/);
    // Children but no goal: right under the header.
    assert.match(strip(renderFlockPanelLines([api], 100, new Map([["%5", "working"]]), { ...on, recap }))[1], /^│ ↳ recap · 3m: Contract merged; next: consumer tests +│$/);
  }));

  it("drops the recap row first when the line budget is tight, before any child row (UX2-12)", withLead((dir) => {
    const recap = { text: "Contract merged", timestamp: new Date(1_000_000).toISOString() };
    const children = Array.from({ length: 6 }, (_, i) => makeChild(dir, `c${i}`, `%${i + 1}`));
    const phases = new Map(children.map((c: any) => [c.surface, "working"] as [string, string]));
    const render = (count: number, rows?: number, withRecap = true) =>
      strip(renderFlockPanelLines(children.slice(0, count), 120, phases, { ...on, goal, ...(withRecap ? { recap } : {}) }, rows));
    // Header, goal, recap, 6 rows, hint: 10 lines fit the default budget.
    const roomy = render(6);
    assert.equal(roomy.length, 10);
    assert.match(roomy[2], /↳ recap/);
    // 9 lines of budget: the 6 rows fit only without the recap, so it goes and every row stays.
    const tight = render(6, 27);
    assert.deepEqual(tight, render(6, 27, false));
    assert.equal(tight.length, 9);
    assert.ok(!tight.some((line) => line.includes("recap")));
    assert.ok(!tight.some((line) => /\+\d+ more/.test(line)), "no child is summarised away");
    // Smallest budget (header, goal, one line, hint): no recap with a child; with no child, it fits.
    assert.ok(!render(1, 9).some((line) => line.includes("recap")));
    assert.match(render(0, 9)[2], /↳ recap · <1m: Contract merged/);
  }));

  it("budgets screen lines, not children: 10 at most or a third of the terminal, one urgent guide, the rest summarised (UX2-12)", withLead((dir) => {
    const asking = Array.from({ length: 6 }, (_, i) => makeChild(dir, `ask${i}`, `%${i + 1}`, { questions: new Map([[`q-${i + 1}`, { audience: "user", question: `Pick ${i}?` }]]) }));
    const approving = Array.from({ length: 6 }, (_, i) => makeChild(dir, `app${i}`, `%${i + 11}`));
    const working = makeChild(dir, "busy", "%30");
    const phases = new Map([...asking.map((c: any) => [c.surface, "question"]), ...approving.map((c: any) => [c.surface, "approval"]), ["%30", "working"]] as Array<[string, string]>);
    const render = (rows?: number) => strip(renderFlockPanelLines([working, ...asking, ...approving], 120, phases, { ...on, goal }, rows));
    for (const [rows, budget] of [[undefined, 10], [60, 10], [24, 8], [9, 4]] as const) {
      const lines = render(rows);
      assert.equal(lines.length, budget, `rows ${rows}`);
      assert.match(lines[1], /◎ Ship odds-api v2 contract/);
      assert.match(lines.at(-1)!, /^╰ \? ask0 needs your answer · \/fl then a ─+╯$/, "the hint stays");
    }
    const lines = render();
    // Header, goal, the most urgent row and its guide, 4 more rows, the summary, the hint.
    assert.match(lines[2], /\? .*ask0 .*asking · question 1 → YOU │$/);
    assert.match(lines[3], /^│   ↳ asks YOU: "Pick 0\?" · \/flock → a to answer +│$/);
    assert.equal(lines.filter((line) => line.includes("↳")).length, 1, "one urgent instruction");
    assert.ok(lines.slice(4, 8).every((line) => /asking|needs approval/.test(line)), "the most urgent rows stay; working is summarised");
    assert.match(lines[8], /^│ \+8 more · 1 working · 1 asking · 6 needs approval · \/flock +│$/);
    // Too short for a guide: rows and the summary only.
    assert.deepEqual(render(15).slice(2, 4).map((line) => line.replace(/ +│$/, "")), [lines[2].replace(/ +│$/, ""), "│ +12 more · 1 working · 5 asking · 6 needs approval · /flock"]);
  }));

  it("lists several children with their states, question ids, → YOU for the user, and waddles the duck while one works", withLead((dir) => {
    const working = makeChild(dir, "api", "%5", { orders: new Map([["wo-7", { state: "accepted" }]]), activity: { toolActive: false, lastText: "running npm test" } });
    const asking = makeChild(dir, "web", "%6", { questions: new Map([["q-2", { re: "wo-3", audience: "user", question: "v1?" }]]) });
    const done = makeChild(dir, "docs", "%7", { merged: true });
    const phases = new Map([["%5", "working"], ["%6", "question"], ["%7", "done"]]);
    const panel = (now: number, width = 120) => { Date.now = () => now; return renderFlockPanelLines([working, asking, done], width, phases, { ...on, goal }); };
    const lines = strip(panel(1_000_000));
    assert.equal(lines.length, 7);
    assert.match(lines[0], /^╭ 🦆·{0,2} ● flock {0,2} · ◎ goal active · 1 working · 1 asking · 1 ready to close ─+ ○ autospawn \| ○ autoclose \| review off ╮$/);
    assert.match(lines[1], /◎ Ship odds-api v2 contract · 0\/2 checks/);
    assert.match(lines[2], /◉|⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏/);
    assert.match(lines[2], /◆5 api order 7 \(\/|◆5 api order 7 /);
    assert.match(lines[2], /↳ running npm test +working │$/);
    assert.match(lines[3], /\? .*◆6 web .* asking · question 2 → YOU │$/);
    assert.match(lines[4], /^│   ↳ asks YOU: "v1\?" · \/flock → a to answer +│$/);
    assert.match(lines[5], /✓ .*◆7 docs .* ready to close · merged · \/flock → c to close │$/);
    assert.match(lines[6], /^╰ \? web needs your answer · \/fl then a ─+╯$/);
    // The duck waddles one frame per 400ms while a child works and stays still under reduced motion.
    const duck = (now: number) => strip(panel(now))[0].slice(0, 7);
    assert.notEqual(duck(1_000_000), duck(1_000_400));
    // rv-24: one space from the duck to the dot; the name takes the frame's padding, so the title keeps its width.
    for (const now of [1_000_000, 1_000_400, 1_000_800]) assert.match(strip(panel(now))[0], /^╭ 🦆( ● flock  |· ● flock |·· ● flock) · ◎/);
    assert.equal(new Set([1_000_000, 1_000_400, 1_000_800].map((now) => strip(panel(now))[0].length)).size, 1);
    process.env.PI_FLOCK_REDUCED_MOTION = "1";
    assert.match(strip(panel(1_000_400))[0], /^╭ 🦆 ● flock ·/);
    assert.equal(duck(1_000_000), duck(1_000_400));
    // No one working: the duck sits still.
    delete process.env.PI_FLOCK_REDUCED_MOTION;
    assert.match(strip(renderFlockPanelLines([done], 100, phases, on))[0], /^╭ 🦆 ● flock · 1 ready to close/);
  }));

  it("tells the user the next step under each attention row and in the hint, most urgent first (U-4)", withLead((dir) => {
    const { PALETTE } = paletteModule;
    const userQ = makeChild(dir, "smoke", "%1", { questions: new Map([["q-1", { re: "wo-1", audience: "user", question: "Use the dev stack or nonprod? ".repeat(6) }]]) });
    const leadQ = makeChild(dir, "lead-q", "%2", { questions: new Map([["q-5", { audience: "orchestrator", question: "Which port?" }]]) });
    const review = makeChild(dir, "web", "%3", { lastReport: { re: "wo-4", status: "partial", chip: "partial", text: "Status: partial\nChanges: half\nOpen questions: Which schema?" } });
    const done = makeChild(dir, "docs", "%4");
    const idle = makeChild(dir, "api", "%5");
    const phases = new Map([["%1", "question"], ["%2", "question"], ["%3", "reported"], ["%4", "done"], ["%5", "ready"]]);
    const render = (agents: any[], width = 100) => renderFlockPanelLines(agents, width, phases, on);
    const text = (agents: any[], width = 100) => strip(render(agents, width));

    const all = text([idle, done, review, leadQ, userQ]);
    // A long question is cut; the instruction after it stays.
    const userGuide = all.find((line: string) => line.includes("asks YOU"))!;
    assert.match(userGuide, /^│   ↳ asks YOU: "Use the dev stack or nonprod\? .*…" · \/flock → a to answer │$/);
    assert.ok(all.some((line: string) => /^│   ↳ asks the lead: "Which port\?" +│$/.test(line)), "lead questions say who answers, no key");
    // RX-1: who acts next, the report's gist (Open questions first) and the keys; the gist goes first when narrow.
    assert.ok(text([review], 150).some((line: string) => /^│   ↳ ✋ reported partial on order 4, the lead didn't reply: "Which schema\?" · \/fl → m order · c close · f pane · n ask lead +│$/.test(line)));
    assert.ok(text([review], 120).some((line: string) => /^│   ↳ ✋ reported partial on order 4, the lead didn't reply · \/fl → m order · c close · f pane · n ask lead +│$/.test(line)));
    assert.ok(all.some((line: string) => /docs .* ready to close · \/flock → c to close │$/.test(line)));
    assert.ok(render([userQ]).some((line: string) => line.includes(`${PALETTE.question.ansi}   ↳ asks YOU`)), "question guide is amber");
    assert.ok(render([review]).some((line: string) => line.includes(`${PALETTE.reported.ansi}   ↳ ✋ reported`)), "the waiting guide is in the reported colour");

    // Hint priority: question for you > review > ready to close > generic. A lead question is not the user's step.
    const hint = (agents: any[]) => text(agents).at(-1);
    assert.match(hint([idle, done, review, leadQ, userQ])!, /^╰ \? smoke needs your answer · \/fl then a ─+╯$/);
    assert.match(text([idle, done, leadQ, review], 130).at(-1)!, /^╰ ✋ web reported partial on order 4 — the lead didn't reply · \/fl: m order · c close · f pane · n ask lead ─+╯$/);
    assert.match(hint([idle, leadQ, done])!, /^╰ ✓ docs is ready to close · \/flock then c ─+╯$/);
    assert.match(hint([idle, leadQ])!, /^╰ \/fl to open the dashboard ─+╯$/);
    // Bold, in the state's colour.
    assert.ok(render([userQ]).at(-1)!.includes(`\x1b[1m${PALETTE.question.ansi}? smoke needs your answer`));
    assert.ok(render([done]).at(-1)!.includes(`\x1b[1m${PALETTE.done.ansi}✓ docs is ready to close`));
    // Narrow panels stay in bounds.
    for (const width of [60, 30, 12]) assert.ok(render([userQ, review, done], width).every((line: string) => visibleWidth(line) === width), `width ${width}`);

    // The dashboard view carries the same attention, so it can pick the same child.
    const view = dashboardView([idle, done, review, userQ], on, phases);
    assert.deepEqual(view.children.map((c: any) => [c.name, c.attention]), [["api", undefined], ["web", "reported"], ["smoke", "question"], ["docs", "done"]]);
  }));

  it("shows `needs approval` while a child's own launch approval waits in its pane (P1-7)", withLead(async (dir) => {
    const { PALETTE } = paletteModule;
    const { recommendedKey } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const repo = makeChild(dir, "api", "%5", { orders: new Map([["wo-2", { state: "accepted" }]]) });
    const review = makeChild(dir, "web", "%3", { lastReport: { re: "wo-4", status: "done", chip: "done", text: "Status: done" } });
    const phases = new Map([["%5", "approval"], ["%3", "reported"]]);
    const render = () => renderFlockPanelLines([review, repo], 110, phases, on);
    const lines = strip(render());
    // A done report shows `reported` only while a message for it is queued: its next order, not your step.
    assert.match(lines[0], /· 1 needs approval · 1 next order queued/);
    assert.ok(lines.some((line: string) => /◆ .*◆5 api order 2 .* needs approval │$/.test(line)), lines.join("\n"));
    assert.ok(lines.some((line: string) => /^│   ↳ asks YOU to approve a launch in its pane · \/fl → f to approve there +│$/.test(line)));
    // It blocks the child like a question for you: it leads the hint, in amber.
    assert.match(lines.at(-1)!, /^╰ ◆ api waits for your approval · \/fl then f ─+╯$/);
    assert.ok(render().at(-1)!.includes(`\x1b[1m${PALETTE.approval.ansi}◆ api waits`));
    const view = dashboardView([review, repo], on, phases);
    const api = view.children.find((c: any) => c.name === "api");
    assert.equal(strip([api.status])[0], "needs approval");
    assert.equal(api.attention, "approval");
    assert.deepEqual(recommendedKey(api), { action: "focus", phase: "approval" });
  }));

  it("stays within narrow widths, falling back to glyph counts", withLead((dir) => {
    const children = ["a", "b", "c"].map((name, i) => makeChild(dir, name, `%${i + 1}`, { activity: { toolActive: false, lastText: "some text" } }));
    for (const width of [50, 30, 16, 3]) {
      const lines = renderFlockPanelLines(children, width, new Map(), { ...on, goal });
      assert.ok(lines.every((line: string) => visibleWidth(line) === width), `width ${width}`);
    }
    assert.match(strip(renderFlockPanelLines(children, 62, new Map(), on))[0], /^╭ 3 starting ─+ ○ autospawn \| ○ autoclose \| review off ╮$/);
    assert.match(strip(renderFlockPanelLines(children, 53, new Map(), on))[0], /^╭ 3◌ ─+ ○ autospawn \| ○ autoclose \| review off ╮$/);
  }));

  it("sends dashboard messages through the subagent_message path and leaves the lead a quiet note", withLead((dir) => {
    const { api, sentMessages } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const child = makeChild(dir, "api", "%5", { questions: new Map([["q-1", { re: "wo-1" }], ["q-2", { re: "wo-1" }]]) });
    runningMap.set(child.id, child);
    const send = (kind: string, message: string, re?: string) => sendUserMessage({ name: "api", kind, message, re });
    send("order", "Run the e2e suite\nthen report");
    send("info", "heads-up");
    send("answer", "use v2", "q-1");
    send("cancel", "", "wo-1");
    const inbox = queuedInbox(child.sessionFile);
    assert.deepEqual(inbox, [
      { v: 2, id: "wo-1", kind: "order", text: "Run the e2e suite\nthen report" },
      { v: 2, id: "m-1", kind: "info", text: "heads-up" },
      { v: 2, id: "m-2", kind: "answer", re: "q-1", text: "use v2" },
      { v: 2, id: "m-3", kind: "cancel", re: "wo-1", text: "" },
    ]);
    assert.deepEqual(JSON.parse(readFileSync(`${child.sessionFile}.orders.json`, "utf8")), { "wo-1": { state: "queued", text: "Run the e2e suite" } });
    assert.deepEqual(sentMessages.map(({ message, options }) => [message.customType, message.content, options]), [
      ["flock_user_message", 'You sent order wo-1 to "api": Run the e2e suite', { triggerTurn: false }],
      ["flock_user_message", 'You sent info m-1 to "api": heads-up', { triggerTurn: false }],
      ["flock_user_message", 'You sent answer m-2 re q-1 to "api": use v2', { triggerTurn: false }],
      ["flock_user_message", 'You sent cancel m-3 re wo-1 to "api"', { triggerTurn: false }],
    ]);
    // The answer settled q-1 like the tool does; the cancel then settled the rest.
    assert.equal(child.questions.size, 0);
    // A failed send leaves no note.
    sentMessages.length = 0;
    const failed = sendUserMessage({ name: "nobody", kind: "order", message: "x" });
    assert.ok(failed.details.error);
    assert.deepEqual(sentMessages, []);
  }));

  it("shows orders and questions as `order 7` / `question 2` and never a message id on screen; the model keeps the ids (UX-8)", withLead(async (dir) => {
    const { FlockDashboard } = await import("../pi-extension/subagents/flock-dashboard.ts");
    (await import("@earendil-works/pi-coding-agent")).initTheme();
    const { api, sentMessages, registeredMessageRenderers } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t, inverse: (t: string) => t };
    const render = (message: any, expanded = false) =>
      strip(registeredMessageRenderers.find((entry: any) => entry.name === message.customType).renderer(message, { expanded }, theme).render(200)).join("\n");
    const child = makeChild(dir, "api", "%5", { cwd: "/r/api", questions: new Map([["q-2", { re: "wo-1", audience: "user", question: "v1?" }]]) });
    runningMap.set(child.id, child);
    const send = (kind: string, message: string, re?: string) => sendUserMessage({ name: "api", kind, message, re });
    send("order", "Run the e2e suite");
    send("info", "heads-up");
    send("answer", "use v2", "q-2");
    send("cancel", "", "wo-1");
    assert.ok(sentMessages.slice(1).every(({ message }) => /\bm-\d/.test(message.content)), "the model still reads the message ids");
    assert.deepEqual(sentMessages.map(({ message }) => render(message).trim()), [
      "✉ You sent order 1 to api: Run the e2e suite",
      "✉ You sent info to api: heads-up",
      "✉ You answered question 2 from api: use v2",
      "✉ You cancelled order 1 for api",
    ]);
    // A note written before details.text existed falls back to its content, ids made human.
    const older = { customType: "flock_user_message", content: 'You sent answer m-2 re q-1 to "api": use v2', details: { name: "api", kind: "answer", id: "m-2", re: "q-1" } };
    assert.equal(render(older).trim(), '✉ You sent answer re question 1 to "api": use v2');

    // A close with an undelivered info message: the steer keeps `m-5`, the card doesn't.
    steerSubagent(child, "fyi", { id: "m-5", kind: "info" });
    const note = closeNote(child, userClosedNote(child, { exitCode: 0, elapsed: 1, sessionFile: child.sessionFile }));
    assert.match(note.message.content, /\[orchestrator info m-5\] fyi/);
    child.questions = new Map([["q-3", { re: "wo-1", audience: "user", question: "v2?" }]]);

    const screens = [
      ...sentMessages.map(({ message }) => render(message)),
      render(older), render(note.message), render(note.message, true),
      ...strip(renderFlockPanelLines([child], 120, new Map([["%5", "question"]]), on)),
      ...strip(legendLines()),
      ...strip(new FlockDashboard({ requestRender() {}, terminal: { rows: 40 } }, () => dashboardView([child], on, new Map([["%5", "question"]])), () => {}).render(120)),
    ].join("\n");
    assert.match(screens, /\[orchestrator info\] fyi/);
    assert.match(screens, /question 3 → YOU/);
    assert.match(screens, /QUESTION 3 FOR YOU/);
    assert.doesNotMatch(screens, /\bm-\d/);
  }));

  it("dashboard header: flock mode's dot in the title, the same switches without delegate", withLead(async (dir) => {
    const { FlockDashboard } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const child = makeChild(dir, "api", "%5");
    const top = (panel: any) => strip(new FlockDashboard({ requestRender() {}, terminal: { rows: 40 } }, () => dashboardView([child], panel, new Map()), () => {}).render(100))[0];
    assert.match(top({ ...on, autoClose: true, reviewMode: "ask", reviewRounds: 1 }), /^╭ 🦆 ● flock · \[Children\] · 1 starting ─+ ○ autospawn \| ● autoclose \| review ask ×1 · , settings ╮$/);
    assert.match(top({ flockOn: false, autoSpawn: false }), /^╭ 🦆 ○ flock · \[Children\] · 1 starting ─+ ○ autospawn \| ○ autoclose \| review off · , settings ╮$/);
    // HL-2: the goal badge is its status and ticket; the objective is in no dashboard title at any width.
    const goal = { objective: "Ship the odds-api v2 contract", criteria: [], status: "active", ticket: "ABC-1234" };
    assert.equal(strip([dashboardView([child], { ...on, goal }, new Map()).title])[0], "◎ goal active · ABC-1234 · 1 starting");
    for (const status of ["active", "paused", "complete"]) {
      const panel = { ...on, goal: { ...goal, status } };
      for (const width of [200, 160, 120, 90, 70, 40]) {
        const title = strip(new FlockDashboard({ requestRender() {}, terminal: { rows: 40 } }, () => dashboardView([child], panel, new Map()), () => {}).render(width))[0];
        assert.doesNotMatch(title, /Ship|odds/, `${status} ${width}`);
      }
    }
  }));

  it("/flock opens the dashboard overlay on live data; m sends an order and the note renders dim", withLead(async (dir) => {
    const { queueQuestion, queueReport } = await import("../pi-extension/subagents/reports.ts");
    const { api, sentMessages, registeredCommands, registeredMessageRenderers, startSession } = createMockExtensionApi();
    api.getActiveTools = () => ["subagent"];
    (subagentsModule as any).default(api);
    startSession();
    const child = makeChild(dir, "api", "%5", { cwd: "/r/api" });
    runningMap.set(child.id, child);
    queueQuestion(child.sessionFile, { v: 2, id: "q-4", re: "wo-1", audience: "user", name: "api", agent: "repo", question: "Ship Friday?" });
    deliverPendingQuestion(child);
    queueReport(child.sessionFile, { v: 2, re: "wo-1", state: "report", report: "Status: partial\nChanges: a", aborted: false, fields: { status: "partial" } } as any);
    deliverPendingReport(child);
    sentMessages.length = 0;

    const answers: unknown[] = ["New order — new work for api, one report", "Bump the version"];
    const selects: string[][] = [];
    const opened: any[] = [];
    let screen: string[] = [];
    const ctx = { hasUI: true, sessionManager: { getBranch: () => [] }, ui: {
      notify() {},
      select: async (_title: string, options: string[]) => { selects.push(options); return answers.shift(); },
      editor: async () => answers.shift(),
      custom: (factory: Function, options: any) => new Promise((done) => {
        opened.push(options);
        const view = factory({ terminal: { rows: 40 }, requestRender() {} }, {}, {}, done);
        // DX-8: nothing needs the user (no phase yet): Home first, ↓ selects api.
        if (opened.length === 1) view.handleInput("\x1b[B");
        if (opened.length === 1) screen = strip(view.render(120));
        view.handleInput(opened.length === 1 ? "m" : "\x1b");
      }),
    } };
    await registeredCommands.find((c: any) => c.name === "flock").handler("", ctx);
    const { onHandle, ...shown } = opened[0];
    assert.deepEqual(shown, { overlay: true, overlayOptions: { width: "90%", maxHeight: "80%", anchor: "center" } });
    assert.equal(typeof onHandle, "function", "the dashboard gets its overlay handle (wo-2/rv-20 focus hand-off)");
    assert.equal(opened.length, 2, "the dashboard reopens after the editor");
    const text = screen.join("\n");
    assert.match(text, /QUESTION 4 FOR YOU/);
    // m with an open question offers the answer first; a new order is still one choice away.
    assert.deepEqual(selects[0], [
      'Answer question 4: "Ship Friday?" — reply to its question; it continues the current order',
      "New order — new work for api, one report",
      "Info — context only, no turn, no report",
    ]);
    assert.match(text, /━━ order 1[^]*◐ report partial/);
    assert.match(text, /cwd +\/r\/api/);
    assert.equal(sentMessages.length, 1);
    const note = sentMessages[0];
    assert.equal(note.message.content, 'You sent order wo-1 to "api": Bump the version');
    const { renderer } = registeredMessageRenderers.find((entry: any) => entry.name === "flock_user_message");
    const rendered = renderer(note.message, { expanded: false }, {}).render(80);
    assert.ok(rendered[1].startsWith(paletteModule.PALETTE.ready.ansi), "dim");
  }));

  /** A child registered in lead session `lead`'s registry under `sessionDir`, with its session file and loadout on disk. */
  const registerChild = (dir: string, sessionDir: string, lead: string, name: string) => {
    const sessionFile = join(dir, `${name}.jsonl`);
    writeFileSync(sessionFile, JSON.stringify({ type: "session", id: `${name}-session` }) + "\n");
    writeSubagentLoadout(sessionFile, { agent: "repo", toolAllowlist: null, model: null, thinking: null, systemPromptMode: null, identity: null, spawnable: null, autoExit: false, cwd: dir, intent: "fix-login", agentDir: null });
    registerName(join(sessionDir, "artifacts", lead), name, { sessionFile, sessionId: `${name}-session`, lastOrder: 1 });
    return sessionFile;
  };

  it("lists this session's registered children that are not running and can still reopen (U-3c)", withLead((dir) => {
    const sessionDir = join(dir, "sessions");
    const leadDir = join(sessionDir, "artifacts", "lead");
    registerChild(dir, sessionDir, "lead", "api");
    registerChild(dir, sessionDir, "lead", "old");
    registerChild(dir, sessionDir, "other", "stranger");
    rmSync(registerChild(dir, sessionDir, "lead", "gone"));
    assert.deepEqual(closedChildren(leadDir, new Set(["api"])), [{ name: "old", sessionFile: join(dir, "old.jsonl"), registryDir: leadDir, agent: "repo", autoExit: false, cwd: dir, intent: "fix-login", lastReport: undefined }], "running, other sessions' and unreopenable children are left out");
    assert.deepEqual(closedChildren(join(sessionDir, "artifacts", "nobody"), new Set()), []);
  }));

  it("the dashboard shows the status and every open order; /flock progress opens its Home; x cancels only the running and queued ones (S2-03, DX-8)", withLead(async (dir) => {
    const { FlockDashboard, cancelTargets } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const now = Date.now();
    // Active for a minute; its bash call started 5 s ago.
    const observed = observeStatus(createStatusState({ startTimeMs: now - 90_000 }), { snapshot: "present", updatedAt: now - 1000, sequence: 1, phase: "active", active: true, activeScope: "tool", activeSince: now - 60_000, latestEvent: "tool_execution_start", activityLabel: "bash" }, now - 1000);
    const child = makeChild(dir, "api", "%5", { statusState: observed, activity: { toolActive: true, toolStartedAt: now - 5000 } });
    setOrderState(child, "wo-1", "queued", "Old order");
    setOrderState(child, "wo-1", "accepted");
    setOrderState(child, "wo-2", "queued", "Current order");
    setOrderState(child, "wo-2", "accepted");
    setOrderState(child, "wo-3", "queued", "Next order");
    runningMap.set(child.id, child);

    const [row] = dashboardView([child], on, new Map()).children;
    assert.equal(strip([row.status])[0], "working · bash 5s");
    const details = strip(new FlockDashboard({ requestRender() {}, terminal: { rows: 40 } }, () => dashboardView([child], on, new Map()), () => {}, "api").render(120)).join("\n");
    assert.match(details, /orders +1 · accepted · Old order/);
    assert.match(details, /│ +2 · working · Current order/);
    assert.match(details, /│ +3 · queued · Next order/);
    assert.deepEqual(cancelTargets(row), ["wo-2", "wo-3"], "the child only cancels its running order and queued ones");

    const { api, registeredCommands } = createMockExtensionApi();
    api.getActiveTools = () => ["subagent"];
    (subagentsModule as any).default(api);
    let progress: string[] = [];
    const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
    const ctx = { hasUI: true, sessionManager: { getBranch: () => [] }, ui: { custom: (factory: Function) => new Promise<void>((done) => {
      const view = factory({ terminal: { rows: 40 }, requestRender() {} }, theme, {}, done);
      progress = strip(view.render(200));
      view.handleInput("\x1b");
    }), notify() {}, setWidget() {}, setStatus() {} } };
    await registeredCommands.find((c: any) => c.name === "flock").handler("progress", ctx);
    const home = progress.join("\n");
    assert.match(home, /│ › 1› \S+ ◆5 api|│ › +⌂ Home/, home);
    assert.match(home, /│ ⌂ Home +│/, "the details show Home");
    assert.match(home, /children +1 working/, "the same state counts as the panel");
  }));

  it("live attention beats merged; an unmerged worktree child that is done reads `done · not merged`, not ready to close; auto-close is unchanged (UX2-02)", withLead(async (dir) => {
    const { PALETTE } = paletteModule;
    const { recommendedKey } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const { isFinished } = await import("../pi-extension/subagents/panel.ts");
    const worktree = (name: string, surface: string, extra: any = {}) =>
      makeChild(dir, name, surface, { cwd: join(dir, "repo", ".worktrees", name), sourceCwd: join(dir, "repo"), lastReport: { status: "done", chip: "done", text: "Status: done" }, orders: new Map(), ...extra });
    const asking = worktree("asking", "%1", { merged: true, questions: new Map([["q-1", { re: "wo-2", audience: "user", question: "v1 or v2?" }]]) });
    const approval = worktree("approval", "%2", { merged: true });
    const reported = worktree("reported", "%3", { merged: true });
    const failed = worktree("failed", "%4", { merged: true });
    const unmerged = worktree("unmerged", "%5", { merged: false });
    const unchecked = worktree("unchecked", "%6");
    const merged = worktree("merged", "%7", { merged: true });
    const plain = makeChild(dir, "plain", "%8", { lastReport: { status: "done", chip: "done", text: "Status: done" }, orders: new Map() });
    const phases = new Map([["%1", "question"], ["%2", "approval"], ["%3", "reported"], ["%4", "failed"], ["%5", "done"], ["%6", "done"], ["%7", "done"], ["%8", "done"]]);
    const view = dashboardView([asking, approval, reported, failed, unmerged, unchecked, merged, plain], on, phases);
    const states = Object.fromEntries(view.children.map((c: any) => [c.name, [strip([c.status])[0], c.attention]]));
    assert.deepEqual(states, {
      asking: ["asking · question 1 → YOU", "question"],
      approval: ["needs approval", "approval"],
      reported: ["next order queued", undefined],
      failed: ["failed", "failed"],
      unmerged: ["done · not merged", undefined],
      unchecked: ["done · not merged", undefined],
      merged: ["ready to close · merged", "done"],
      plain: ["ready to close", "done"],
    });
    const done = view.children.find((c: any) => c.name === "unmerged");
    assert.ok(done.status.startsWith(PALETTE.done.ansi), "in the done colour");
    assert.equal(recommendedKey(done), undefined, "c is not lit as the next step");
    const lines = strip(renderFlockPanelLines([unmerged], 100, phases, on));
    assert.ok(lines.some((line) => /✓ .*unmerged .* done · not merged │$/.test(line)), lines.join("\n"));
    assert.match(lines[0], /· 1 done ─/);
    assert.match(lines.at(-1)!, /^╰ \/fl to open the dashboard ─+╯$/);
    // Auto-close still follows the phase: a done report with nothing open closes, merged or not; an asking child never does.
    assert.equal(isFinished(unmerged, "done"), true);
    assert.equal(isFinished(asking, "question"), false);
  }));

  it("a closed child whose checkout was pruned keeps its report but can't be reopened (UX2-03)", withLead(async (dir) => {
    const { FlockDashboard } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const sessionDir = join(dir, "sessions");
    const leadDir = join(sessionDir, "artifacts", "lead");
    const checkout = join(dir, "repo", ".worktrees", "old");
    mkdirSync(checkout, { recursive: true });
    const sessionFile = join(dir, "old.jsonl");
    writeFileSync(sessionFile, JSON.stringify({ type: "session", id: "old-session" }) + "\n");
    writeSubagentLoadout(sessionFile, { agent: "repo", toolAllowlist: null, model: null, thinking: null, systemPromptMode: null, identity: null, spawnable: null, autoExit: false, cwd: checkout, intent: "fix-login", agentDir: null });
    registerName(leadDir, "old", { sessionFile, sessionId: "old-session", lastOrder: 1, lastReport: { re: "wo-1", status: "done", chip: "done", text: "" } });
    assert.equal(closedChildren(leadDir, new Set())[0].checkoutRemoved, undefined);
    rmSync(checkout, { recursive: true });
    const closed = closedChildren(leadDir, new Set());
    assert.equal(closed[0].checkoutRemoved, true);

    const picks: any[] = [];
    const view = new FlockDashboard({ requestRender() {}, terminal: { rows: 40 } }, () => dashboardView([], on, new Map(), closed), (pick: any) => picks.push(pick), "old");
    const raw = view.render(110);
    const text = strip(raw).join("\n");
    assert.match(text, /○ old repo  closed  ✓ done/);
    // DT-1: its timeline keeps the report; the registry never kept its text.
    assert.match(text, /━━ order 1[^]*✓ report done\s*│\n│[^│]*│ +report text \(not recorded\)/);
    assert.match(text, /checkout removed; spawn a fresh child/);
    assert.doesNotMatch(text, /m reopens it/);
    assert.ok(raw.some((line: string) => line.includes(`${paletteModule.PALETTE.ready.ansi}m reopen`)), "m is unlit");
    view.handleInput("m");
    assert.deepEqual(picks, []);
  }));

  it("Alt+N focuses the Nth child in panel order, numbered on panel and dashboard rows; nothing past the last (15)", async () => {
    const tmux = fakeTmux({ pane: null });
    const prev = { now: Date.now, motion: process.env.PI_FLOCK_REDUCED_MOTION };
    process.env.PI_FLOCK_REDUCED_MOTION = "1";
    Date.now = () => 1_000_000;
    try {
      const { api, registeredShortcuts } = createMockExtensionApi();
      (subagentsModule as any).default(api);
      // `api` is done, so it sinks below the working ones: panel order is web, db, api.
      for (const [name, surface] of [["api", "%3"], ["web", "%4"], ["db", "%5"]]) runningMap.set(name, makeChild(tmux.dir, name, surface, { registryDir: undefined }));
      const phases = new Map([["%3", "done"], ["%4", "working"], ["%5", "working"]]);
      for (const [surface, phase] of phases) live.childPhases.set(surface, phase);

      const panel = strip(renderFlockPanelLines([...runningMap.values()], 100, phases, on));
      assert.deepEqual(panel.slice(1, 4).map((line) => line.match(/^│ (\d)› \S+ \S+  ◆\d (\w+)/)?.slice(1).join(" ")), ["1 web", "2 db", "3 api"], panel.join("\n"));
      const view = dashboardView([...runningMap.values()], on, phases);
      assert.deepEqual(view.children.map((child: any) => `${child.key} ${child.name}`), ["1 web", "2 db", "3 api"]);

      const notes: string[] = [];
      const ctx = { hasUI: true, ui: { notify: (text: string) => notes.push(text) } };
      const press = (n: number) => registeredShortcuts.get(`alt+${n}`).handler(ctx);
      await press(1);
      await press(3);
      await press(4);
      await press(9);
      assert.deepEqual(tmux.calls(), ["select-pane -t %4", "select-pane -t %3"], "4 and 9: no such child, nothing happens");
      assert.deepEqual(notes, []);

      // A child's own panel (it runs children of its own) has no Alt keys, so no numbers.
      const restoreChild = setEnv({ PI_SUBAGENT_SESSION: "/tmp/child.jsonl" });
      try {
        assert.match(strip(renderFlockPanelLines([...runningMap.values()], 100, phases, on))[1], /^│ \S+ 00:30  ◆4 web/);
      } finally {
        restoreChild();
      }
    } finally {
      runningMap.clear();
      live.childPhases.clear();
      Date.now = prev.now;
      tmux.restore();
      restoreEnvVar("PI_FLOCK_REDUCED_MOTION", prev.motion);
    }
  });

  it("/flock lists a closed child after close, m reopens it live in a new pane, and it leaves the closed list (U-3c)", async () => {
    const tmux = fakeTmux({ pane: null, tmux: "/tmp/fake,1,0", script: (LOG_ARGS) => `${LOG_ARGS}\n[ "$1" = split-window ] && echo %9\nexit 0` });
    const restoreEnv = setEnv({ PI_SUBAGENT_SHELL_READY_DELAY_MS: "0", PI_FLOCK_REDUCED_MOTION: "1" });
    const { dir } = tmux;
    // An aborted watcher leaves the running map once its in-flight tmux read returns.
    const gone = async () => { for (let i = 0; runningMap.size && i < 500; i++) await new Promise((resolve) => setTimeout(resolve, 10)); };
    try {
      const { queueReport } = await import("../pi-extension/subagents/reports.ts");
      const { api, sentMessages, registeredCommands, startSession } = createMockExtensionApi();
      api.getActiveTools = () => ["subagent"];
      (subagentsModule as any).default(api);
      startSession();
      const sessionDir = join(dir, "sessions");
      const leadDir = join(sessionDir, "artifacts", "lead");
      const sessionFile = registerChild(dir, sessionDir, "lead", "svc");
      registerChild(dir, sessionDir, "other", "stranger");
      const child = makeChild(dir, "svc", "%5", { sessionFile, registryDir: leadDir, cwd: dir });
      runningMap.set(child.id, child);
      queueReport(sessionFile, { v: 2, re: "wo-1", state: "report", report: "Status: done", aborted: false, fields: { status: "done", branch: "b", commit: "abc1234def" } } as any);
      deliverPendingReport(child);
      sentMessages.length = 0;

      // Each dashboard opening runs the next step; an approval dialog is approved with Enter.
      const steps: Array<(view: any) => void> = [];
      const screens: string[] = [];
      const editors: string[] = [];
      const ctx = { hasUI: true, cwd: dir, sessionManager: { getBranch: () => [], getSessionDir: () => sessionDir, getSessionId: () => "lead" }, ui: {
        notify(text: string) { throw new Error(text); },
        editor: async (title: string) => { editors.push(title); return "Check the login flow"; },
        custom: (factory: Function) => new Promise((done) => {
          const view = factory({ terminal: { rows: 40 }, requestRender() {} }, {}, {}, done);
          const text = strip(view.render(120)).join("\n");
          if (text.includes("APPROVE")) return view.handleInput("\r");
          screens.push(text);
          (steps.shift() ?? ((v) => v.handleInput("\x1b")))(view);
        }),
      } };
      const flock = () => registeredCommands.find((c: any) => c.name === "flock").handler("", ctx);
      await flock();
      assert.doesNotMatch(screens[0], /closed/, "live: not listed as closed");

      // The pane closes: the child leaves the running map and shows as closed with its last report chip.
      runningMap.delete(child.id);
      // DX-8: nothing needs the user: Home first; ↓ selects svc.
      steps.push((view) => {
        view.handleInput("\x1b[B");
        screens.push(strip(view.render(120)).join("\n"));
        view.handleInput("m");
      });
      await flock();
      assert.match(screens[1], /│ › +⌂ +Home/);
      screens.splice(1, 1);
      assert.match(screens[1], /│ › ○ • svc +│/); // DX-3: its close note is unread
      assert.match(screens[1], /│ ○ svc repo  closed  ✓ done · branch b@abc1234/);
      assert.match(screens[1], /intent +fix-login/);
      // DT-1: the same timeline as a live child, from the lead's records.
      assert.match(screens[1], /━━ order 1[^]*✓ report done · b@abc1234/);
      assert.doesNotMatch(screens[1], /stranger/, "another session's closed child");
      assert.deepEqual(editors, ["Order for svc (reopens its session in a new pane)"]);

      // m reopened it through subagent_message: same session file, name and cwd, order wo-2; the dashboard comes back on it, live.
      const [reopened] = runningMap.values();
      assert.equal(reopened.name, "svc");
      assert.equal(reopened.sessionFile, sessionFile);
      assert.equal(reopened.cwd, realpathSync(dir));
      assert.equal(reopened.surface, "%9");
      assert.equal(readNameRegistry(leadDir).svc.lastOrder, 2);
      assert.equal(readNameRegistry(leadDir).svc.tmuxSocket, "/tmp/fake", "its server, for reconciliation (A2-6)");
      assert.match(tmux.text(), /split-window -d -c \S+ -h/);
      assert.match(screens[2], /│ › 1› \S+ ◆9 svc/);
      assert.doesNotMatch(screens[2], /closed/);
      assert.deepEqual(closedChildren(leadDir, new Set(["svc"])), []);
      assert.deepEqual(sentMessages.map(({ message, options }) => [message.customType, message.content, options]), [
        ["flock_user_message", 'You reopened "svc" with order wo-2: Check the login flow', { triggerTurn: false }],
      ]);

      // Stop its watcher: it leaves the running map and is closed again.
      reopened.abortController.abort();
      await gone();
      assert.equal(runningMap.size, 0);
      assert.deepEqual(closedChildren(leadDir, new Set()).map(({ name }) => name), ["svc"]);
    } finally {
      // A failed assertion must not leave a watcher polling the fake pane.
      for (const running of runningMap.values()) running.abortController?.abort();
      await gone();
      runningMap.clear();
      restoreEnv();
      tmux.restore();
    }
  });
});

describe("home-relative display paths (U-6)", () => {
  const home = homedir();
  const repo = join(home, "workspace", "pi-flock");
  const plain = (lines: string[]) => lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));

  it("displayPath shortens only paths under home, on a path boundary", async () => {
    const { displayPath } = await import("../pi-extension/subagents/display.ts");
    const h = "/Users/someone";
    assert.equal(displayPath("/Users/someone", h), "~");
    assert.equal(displayPath("/Users/someone/", h), "~");
    assert.equal(displayPath("/Users/someone/workspace/pi-flock", h), "~/workspace/pi-flock");
    assert.equal(displayPath("/Users/someone/workspace/pi-flock/", h), "~/workspace/pi-flock/");
    assert.equal(displayPath("/Users/someone/x", `${h}/`), "~/x", "trailing slash on home");
    assert.equal(displayPath("/Users/someone2/x", h), "/Users/someone2/x", "sibling prefix");
    assert.equal(displayPath("/Users/someone2", h), "/Users/someone2");
    assert.equal(displayPath("/tmp/repo", h), "/tmp/repo");
    assert.equal(displayPath("workspace/pi-flock", h), "workspace/pi-flock", "relative path");
    assert.equal(displayPath("/x", "/"), "/x", "root home never shortens");
    assert.equal(displayPath(repo), "~/workspace/pi-flock", "defaults to os.homedir()");
  });

  const child = { id: "repo-1", name: "orders", task: "", agent: "repo", cwd: repo, intent: "fix", surface: "%36", startTime: Date.now(), sessionFile: "orders.jsonl", interactive: true, persistent: true };

  it("panel row, dashboard and border label show ~/…", async () => {
    const lines = plain(renderFlockPanelLines([{ ...child, statusState: createStatusState({ startTimeMs: Date.now() }) }], 120));
    assert.match(lines[1], /\(fix\)/);
    assert.ok(!lines.join("\n").includes(home));

    const { FlockDashboard } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const data = { title: "t", flockOn: true, autoSpawn: false, children: [{ name: "orders", glyph: "○", identity: "◆5 orders", status: "idle", cwd: repo, queued: [], questions: [], reminded: false }] };
    const text = plain(new FlockDashboard({ terminal: { rows: 40 }, requestRender() {} }, () => data as any, () => {}, "orders").render(110)).join("\n");
    assert.match(text, /cwd +~\/workspace\/pi-flock/);
    assert.ok(!text.includes(home));

    assert.equal(childPaneLabel(child), "orders · fix");
    assert.equal(childPaneLabel({ ...child, agent: "ops" }), "orders · fix");
    assert.equal(childPaneLabel({ ...child, agent: "scout", persistent: false }), "orders");
  });

  it("panel tag shows a persistent profile's intent, else its name unless it is repo", () => {
    const row = (extra: object) => plain(renderFlockPanelLines([{ ...child, ...extra, statusState: createStatusState({ startTimeMs: Date.now() }) }], 120))[1];
    assert.match(row({ agent: "ops", intent: undefined }), /orders \(ops\)/);
    assert.match(row({ agent: "ops" }), /\(fix\)/);
    assert.doesNotMatch(row({ agent: "repo", intent: undefined }), /\(repo\)/);
    assert.match(row({ agent: "scout", intent: undefined, persistent: false }), /\(scout\)/);
  });

  it("lead message content and tool result text keep the absolute path", async () => {
    const { queueReport } = await import("../pi-extension/subagents/reports.ts");
    const dir = createTestDir("pi-home-paths-");
    const { api, sentMessages } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    try {
      const running = { ...child, sessionFile: join(dir, "orders.jsonl"), persistent: true, statusState: createStatusState({ startTimeMs: 0 }) };
      queueReport(running.sessionFile, { v: 2, re: "wo-1", state: "report", report: "Status: done", aborted: false } as any);
      deliverPendingReport(running);
      assert.equal(sentMessages.at(-1).message.content, `Sub-agent "orders" (fix) [${repo}] reports on wo-1:\n\nStatus: done`);
      const occupied = handleOccupiedSpawn({ name: "other", task: "x" }, { name: "orders" }, repo);
      assert.ok(occupied.content[0].text.startsWith(`Directory ${repo} already has`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("shared frame, child card and dashboard goal/recap (U-7)", () => {
  const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

  it("frame: every line is exactly the width, ANSI-safe, cut with …", async () => {
    const { frameBox, frameRow } = await import("../pi-extension/subagents/frame.ts");
    const coloured = `${paletteModule.PALETTE.working.ansi}a coloured title that is long${paletteModule.RESET}`;
    for (const width of [1, 2, 3, 4, 5, 10, 20, 47, 120]) {
      const lines = frameBox({ title: coloured, right: "~/workspace/api", body: [" ◎ a goal that is far too long to fit in a narrow pane", " left", ""], hint: "/flock", hintRight: "tools" }, width);
      assert.equal(lines.length, 5, `width ${width}`);
      for (const line of [...lines, frameRow(" left", "right ", width)]) assert.equal(visibleWidth(line), width, `width ${width}: ${JSON.stringify(strip(line))}`);
    }
    const twenty = frameBox({ title: "title", body: [" ◎ a goal that is far too long"], hint: "/flock" }, 20).map(strip);
    assert.deepEqual(twenty, ["╭ title ───────────╮", "│ ◎ a goal that is…│", "╰ /flock ──────────╯"]);
    assert.deepEqual(frameBox({ title: "x", body: ["y"] }, 3).map(strip), ["╭─╮", "│y│", "╰─╯"]);
    assert.equal(frameBox({ title: "x", body: [] }, 0).length, 0);
    assert.equal(strip(frameRow("left", "right", 3)), "│…│", "right alone too wide is cut with …");
  });

  it("child card: framed full and compact card in every phase, with goal, recap and next step", async () => {
    const { registerProgress } = await import("../pi-extension/subagents/progress.ts");
    const { PALETTE } = paletteModule;
    const theme = { fg: (_c: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text, inverse: (text: string) => text };
    const recap = { type: "custom", customType: "ac-recap", timestamp: new Date(Date.now() - 5 * 60_000).toISOString(), data: { text: "Frame shared, tests green" } };
    const saved = process.env.PI_FLOCK_REDUCED_MOTION;
    process.env.PI_FLOCK_REDUCED_MOTION = "1";
    const snapshot = classifyStatus(createStatusState({ startTimeMs: 0 }), 1);
    try {
      for (const phase of Object.keys(PALETTE) as Array<keyof typeof PALETTE>) {
        // Whenever a phase is published, the lead widget row shows the same colour and glyph as the card.
        const row = widgetState(snapshot, phase);
        assert.equal(WIDGET_PHASE[row], phase, phase);
        assert.equal(widgetGlyph(row, 0, true), PALETTE[phase].glyph, `${phase} glyph`);
        for (const withRecap of [true, false]) {
          const { api, fire } = createMockExtensionApi();
          let widget: any;
          const tui = { terminal: { rows: 40 }, requestRender() {} };
          const next = phase === "question" ? { full: "Waiting for an answer · type it here", short: "answer here" } : undefined;
          registerProgress(api, () => ({ title: phase.toUpperCase(), phase, identity: "◆5 api", order: "wo-7", location: "~/workspace/api", objective: "Ship the frame", summary: "api", ...(next ? { next } : {}) }));
          fire("session_start", {}, { hasUI: true, sessionManager: { getBranch: () => (withRecap ? [recap] : []) }, ui: { setWidget: (_k: string, f: Function) => { widget = f(tui, theme); } } });
          const full = widget.render(100);
          const plain = full.map(strip);
          assert.ok(full.every((line: string) => visibleWidth(line) === 100), phase);
          assert.match(plain[0], new RegExp(`^╭ ◆5 api · \\${PALETTE[phase].glyph} ${phase.toUpperCase()} · order 7 ─+ ~/workspace/api ╮$`), phase);
          assert.ok(full[0].startsWith(`${paletteModule.ACCENT}╭${paletteModule.RESET} `) && full[0].includes(`${PALETTE[phase].ansi}${PALETTE[phase].glyph} ${phase.toUpperCase()}`), `${phase} colour`);
          assert.match(plain[1], /^│ ◎ Ship the frame +│$/);
          assert.match(plain[2], withRecap ? /^│ ↳ 5m ago · Frame shared, tests green +│$/ : /^│ ↳ No recap yet · \/flock recap +│$/);
          if (next) assert.match(plain[3], /^│ ↪ Waiting for an answer · type it here +│$/);
          assert.match(plain.at(-1), next ? /^╰ answer here ─+╯$/ : /^╰ \/flock ─+╯$/);
          assert.equal(plain.length, next ? 5 : 4);
          assert.ok(!full.join("").includes("toolPendingBg"));

          tui.terminal.rows = 12;
          const compact = widget.render(60);
          assert.equal(compact.length, 2);
          assert.ok(compact.every((line: string) => visibleWidth(line) === 60), phase);
          assert.match(strip(compact[0]), new RegExp(`^╭ \\${PALETTE[phase].glyph} ◆5 api · order 7 ─+╮$`), phase);
          assert.match(strip(compact[1]), next ? /^╰ answer here ─+╯$/ : /^╰ Ship the frame ─+╯$/, phase);
          // No size leaves a lone top edge: every card ends on its bottom edge.
          for (const rows of [12, 40]) {
            tui.terminal.rows = rows;
            for (const width of [1, 3, 20, 69, 70, 100]) {
              const lines = widget.render(width);
              assert.ok(lines.length >= 2 && lines.every((line: string) => visibleWidth(line) === width), `${phase} ${rows}x${width}`);
              assert.equal(strip(lines.at(-1))[0], "╰", `${phase} ${rows}x${width}`);
            }
          }
          fire("session_shutdown", {}, {});
        }
      }
    } finally {
      restoreEnvVar("PI_FLOCK_REDUCED_MOTION", saved);
    }
  });

  it("recap reader: picks the last ac-recap entry, reads only new bytes, and is throttled to 10s per child", async () => {
    const { readRecapUpdate } = await import("../pi-extension/subagents/progress.ts");
    const dir = createTestDir("recap-");
    const file = join(dir, "child.jsonl");
    const entry = (text: string, minute: number) => JSON.stringify({ type: "custom", customType: "ac-recap", timestamp: new Date(minute * 60_000).toISOString(), data: { text } }) + "\n";
    const other = JSON.stringify({ type: "message", message: { role: "user", content: "\"ac-recap\" mentioned in text" } }) + "\n";
    writeFileSync(file, entry("first", 1) + other + entry("second", 2) + other);
    let cursor = await readRecapUpdate(file);
    assert.equal(cursor.recap?.text, "second");
    writeFileSync(file, readFileSync(file, "utf8") + entry("third", 3).slice(0, 20));
    cursor = await readRecapUpdate(file, cursor);
    assert.equal(cursor.recap?.text, "second", "a half-written line waits");
    writeFileSync(file, readFileSync(file, "utf8") + entry("third", 3).slice(20) + other);
    cursor = await readRecapUpdate(file, cursor);
    assert.equal(cursor.recap?.text, "third");

    const agent: any = { sessionFile: file };
    await refreshRecaps([agent], 100_000);
    assert.equal(agent.recapCursor.recap.text, "third");
    writeFileSync(file, readFileSync(file, "utf8") + entry("fourth", 4));
    await refreshRecaps([agent], 109_999);
    assert.equal(agent.recapCursor.recap.text, "third", "throttled");
    await refreshRecaps([agent], 110_000);
    assert.equal(agent.recapCursor.recap.text, "fourth");
    // A missing file never throws.
    await refreshRecaps([{ sessionFile: join(dir, "missing.jsonl") }], 0);
    rmSync(dir, { recursive: true, force: true });
  });

  it("dashboard: the selected child shows its goal (surviving a reload via orders.json) and recap", async () => {
    const { FlockDashboard } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const dir = createTestDir("dash-goal-");
    const sessionFile = join(dir, "api.jsonl");
    const now = Date.now();
    const make = () => ({ id: "c1", name: "api", task: "", agent: "repo", surface: "%5", cwd: "/tmp/api", startTime: now, sessionFile, interactive: true, statusState: createStatusState({ startTimeMs: now }) });
    const first = make();
    setOrderState(first, "wo-1", "queued", "Goal: Find the test command\nScope: read only");
    setOrderState(first, "wo-1", "accepted");
    setOrderState(first, "wo-1", "reported");
    setOrderState(first, "wo-2", "queued", "[orchestrator order wo-2]\nGoal: Ship the frame\nContext: x");
    // Queued orders are not the child's goal yet.
    assert.equal(dashboardView([first], { flockOn: true, autoSpawn: false }, new Map()).children[0].goal, "Find the test command");
    setOrderState(first, "wo-2", "accepted");
    setOrderState(first, "wo-3", "queued", "no goal line");
    setOrderState(first, "wo-3", "accepted");
    const saved = JSON.parse(readFileSync(`${sessionFile}.orders.json`, "utf8"));
    assert.deepEqual(saved, {
      "wo-1": { state: "reported", goal: "Find the test command", text: "Goal: Find the test command" },
      "wo-2": { state: "accepted", goal: "Ship the frame", text: "[orchestrator order wo-2]" },
      "wo-3": { state: "accepted", text: "no goal line" },
    });

    // Reload: a fresh RunningSubagent restores orders and goals from orders.json.
    const reloaded: any = make();
    writeFileSync(sessionFile, JSON.stringify({ type: "custom", customType: "ac-recap", timestamp: new Date(now - 3 * 60_000).toISOString(), data: { text: "Card framed; dashboard next" } }) + "\n");
    await refreshRecaps([reloaded], now);
    const view = dashboardView([reloaded], { flockOn: true, autoSpawn: false }, new Map());
    assert.equal(view.children[0].goal, "Ship the frame");
    assert.deepEqual(view.children[0].recap, { text: "Card framed; dashboard next", age: "3m ago" });
    assert.equal(view.children[0].order, "wo-3");

    const dashboard = new FlockDashboard({ requestRender() {}, terminal: { rows: 40 } }, () => view, () => {}, view.children[0].name);
    const lines = dashboard.render(120).map(strip);
    assert.ok(lines.some((line) => /goal +◎ Ship the frame/.test(line)), lines.join("\n"));
    assert.ok(lines.some((line) => /recap +↳ 3m ago · Card framed; dashboard next/.test(line)), lines.join("\n"));
    const bare = new FlockDashboard({ requestRender() {}, terminal: { rows: 40 } }, () => ({ ...view, children: [{ ...view.children[0], goal: undefined, recap: undefined }] }), () => {}, view.children[0].name);
    const bareLines = bare.render(120).map(strip).join("\n");
    assert.doesNotMatch(bareLines, /goal +◎/);
    assert.match(bareLines, /recap +↳ No recap yet/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads older orders.json files that store bare states", () => {
    const dir = createTestDir("orders-old-");
    const sessionFile = join(dir, "s.jsonl");
    writeFileSync(`${sessionFile}.orders.json`, JSON.stringify({ "wo-1": "reported", "wo-2": "accepted", "wo-3": "bogus" }));
    const running: any = { sessionFile };
    assert.deepEqual([...childOrders(running)].map(([id, { state }]) => [id, state]), [["wo-1", "reported"], ["wo-2", "accepted"]]);
    rmSync(dir, { recursive: true, force: true });
  });

  it("stores each order's first line in orders.json and shows open orders with it; older files without it still work (UX-7)", async () => {
    const { FlockDashboard } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const dir = createTestDir("orders-text-");
    const sessionFile = join(dir, "api.jsonl");
    // Written before `text` existed: a bare state and a `{ state, goal }`.
    writeFileSync(`${sessionFile}.orders.json`, JSON.stringify({ "wo-1": "reported", "wo-2": { state: "accepted", goal: "Ship v1" } }));
    const now = Date.now();
    const child: any = { id: "c1", name: "api", task: "", agent: "repo", surface: "%5", cwd: "/tmp/api", startTime: now, sessionFile, interactive: true, statusState: createStatusState({ startTimeMs: now }) };
    setOrderState(child, "wo-3", "queued", `\n  Add the \x1b[31mretry\x1b[0m test\nScope: x`);
    setOrderState(child, "wo-4", "queued", "y".repeat(200));
    assert.deepEqual(JSON.parse(readFileSync(`${sessionFile}.orders.json`, "utf8")), {
      "wo-1": "reported",
      "wo-2": { state: "accepted", goal: "Ship v1" },
      "wo-3": { state: "queued", text: "Add the retry test" },
      "wo-4": { state: "queued", text: `${"y".repeat(119)}…` },
    });
    const view = dashboardView([child], { flockOn: true, autoSpawn: false }, new Map());
    assert.deepEqual(view.children[0].orderTexts, { "wo-3": "Add the retry test", "wo-4": `${"y".repeat(119)}…` });
    const lines = new FlockDashboard({ requestRender() {}, terminal: { rows: 40 } }, () => view, () => {}, view.children[0].name).render(120).map(strip);
    assert.ok(lines.some((line) => /orders +2 · working +│/.test(line)), lines.join("\n"));
    assert.ok(lines.some((line) => /│ +3 · queued · Add the retry test +│/.test(line)), lines.join("\n"));
    assert.ok(lines.some((line) => /│ +4 · queued · y+… *│/.test(line)), lines.join("\n"));
    assert.ok(!lines.some((line) => /order +order/.test(line)), "the label word is not repeated");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("/flock autoclose", () => {
  const runningMap = runningSubagents as Map<string, any>;
  const strip = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "");

  it("closes a finished child once through the dashboard close, only when on; resets at session start", async () => {
    const tmux = fakeTmux({ pane: null, tmux: "/tmp/fake-tmux,1,0" });
    const { live } = await import("../pi-extension/subagents/state.ts");
    const savedCtx = live.ctx;
    const dir = createTestDir();
    try {
      const pi = createMockExtensionApi();
      let active = ["read"];
      pi.api.getActiveTools = () => active;
      pi.api.setActiveTools = (tools: string[]) => { active = tools; };
      (subagentsModule as any).default(pi.api);
      const notes: string[] = [];
      let panel: any;
      const ctx = { hasUI: true, ui: { notify: (text: string) => notes.push(text), setWidget: (_: string, w: any) => { panel = w; }, setStatus() {} }, sessionManager: { getBranch: () => [] } };
      const header = () => strip(panel(null, {}).render(100)[0]);
      const flock = pi.registeredCommands.find((c) => c.name === "flock");

      let n = 0;
      // Persistent, last report done, phase done, nothing open; `extra` changes one thing.
      const child = (extra: any = {}) => {
        const name = `c${++n}`;
        const agent = {
          id: name, name, agent: "repo", task: "", surface: `%${n}`, startTime: 0, interactive: true, persistent: true,
          sessionFile: join(dir, `${name}.jsonl`), statusState: createStatusState({ startTimeMs: 0 }), orders: new Map(),
          cwd: join(dir, "repo", ".worktrees", name), sourceCwd: join(dir, "repo"), merged: true,
          lastReport: { status: "done", chip: "done", text: "Status: done" },
          ...extra,
        };
        runningMap.set(agent.id, agent);
        return agent;
      };
      const killed = () => tmux.calls().filter((line) => line.startsWith("kill-pane")).map((line) => line.split(" ").at(-1));
      const tick = (phases: Record<string, string>) => closeFinishedChildren(runningMap.values(), new Map(Object.entries(phases)));

      pi.fire("session_start", {}, ctx);
      assert.equal(header().endsWith("○ autospawn | ○ autoclose | review ask ×1 · /fl"), true, header());
      const finished = child();
      tick({ "%1": "done" });
      assert.deepEqual(killed(), [], "off by default");

      await flock.handler("autoclose on", ctx);
      assert.equal(notes.at(-1), "Autoclose on: a child closes once it reports done.");
      assert.match(header(), /○ autospawn \| ● autoclose \| review ask ×1 ╮$/);
      const unmerged = child({ merged: false });
      const plain = child({ cwd: join(dir, "plain"), sourceCwd: join(dir, "plain"), merged: undefined });
      const asking = child({ questions: new Map([["q-1", { question: "?" }]]) });
      const ordered = child({ orders: new Map([["wo-2", { state: "accepted" }]]) });
      const working = child();
      const unread = child();
      mkdirSync(`${unread.sessionFile}.inbox.d`);
      writeFileSync(`${unread.sessionFile}.inbox.d/1.json`, "{}\n");
      const reviewed = child({ lastReport: { status: "blocked", chip: "blocked", text: "Status: blocked" } });
      const phases = Object.fromEntries([...runningMap.values()].map((agent) => [agent.surface, agent === working ? "working" : "done"]));
      tick(phases);
      tick(phases);
      assert.deepEqual(killed(), [finished.surface, unmerged.surface, plain.surface], "once each, merged or not; asking, ordered, working, unread and not-done children stay");
      assert.deepEqual([asking, ordered, working, unread, reviewed].map((agent) => agent.autoClosed), Array(5).fill(undefined));

      // The close note says why, and stays display-only like a user close.
      const result = { name: "", task: "", summary: "", exitCode: 0, elapsed: 5, errorMessage: "tmux pane closed" };
      const note = completionMessage(finished, { ...result, name: finished.name, sessionFile: finished.sessionFile });
      assert.equal(note.message.content, `Auto-closed "${finished.name}": reported done.`);
      assert.equal(note.message.details.autoClosed, "reported done");
      assert.equal(note.options.triggerTurn, false);
      assert.equal(completionMessage(plain, { ...result, name: plain.name, sessionFile: plain.sessionFile }).message.content, `Auto-closed "${plain.name}": reported done.`);

      // A new session starts with autoclose off.
      runningMap.clear();
      pi.fire("session_start", {}, ctx);
      assert.equal(header().endsWith("○ autospawn | ○ autoclose | review ask ×1 · /fl"), true, header());
      const later = child();
      tick({ [later.surface]: "done" });
      assert.deepEqual(killed(), [finished.surface, unmerged.surface, plain.surface]);
    } finally {
      runningMap.clear();
      live.ctx = savedCtx;
      tmux.restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("A2-32: a done report closes only after the lead's run that took it ends; anything the lead sends the child in that run keeps it open", async () => {
    const tmux = fakeTmux({ pane: null, tmux: "/tmp/fake-tmux,1,0" });
    const { live } = await import("../pi-extension/subagents/state.ts");
    const { queueReport } = await import("../pi-extension/subagents/reports.ts");
    const { handleSubagentSteer } = await import("../pi-extension/subagents/orders.ts");
    const savedCtx = live.ctx;
    const dir = createTestDir();
    try {
      const pi = createMockExtensionApi();
      let active = ["read"];
      pi.api.getActiveTools = () => active;
      pi.api.setActiveTools = (tools: string[]) => { active = tools; };
      (subagentsModule as any).default(pi.api);
      pi.lead.ctx.hasUI = true; // the panel, which holds the autoclose switch, runs only with a UI
      pi.startSession();
      await pi.registeredCommands.find((c) => c.name === "flock").handler("autoclose on", pi.lead.ctx);
      pi.lead.holdRuns(); // the lead stays busy in the run a report starts until settle()
      let n = 0;
      const child = () => {
        const name = `c${++n}`;
        const agent: any = {
          id: name, name, agent: "repo", task: "", surface: `%${n}`, startTime: 0, interactive: true, persistent: true,
          sessionFile: join(dir, `${name}.jsonl`), statusState: createStatusState({ startTimeMs: 0 }), orders: new Map(), idSeq: { order: 1, message: 0 },
        };
        runningMap.set(agent.id, agent);
        setOrderState(agent, "wo-1", "accepted");
        return agent;
      };
      const report = (agent: any, re: string) => {
        queueReport(agent.sessionFile, { v: 2, re, state: "report", report: "Status: done", aborted: false, fields: { status: "done" } } as any);
        deliverPendingReport(agent);
      };
      const killed = () => tmux.calls().filter((line) => line.startsWith("kill-pane")).map((line) => line.split(" ").at(-1));
      const tick = (agent: any) => closeFinishedChildren([agent], new Map([[agent.surface, "done"]]));
      const consumeInbox = (agent: any) => rmSync(`${agent.sessionFile}.inbox.d`, { recursive: true, force: true });

      const quiet = child();
      report(quiet, "wo-1");
      assert.equal(quiet.lastReport.status, "done", "the lead has the report");
      tick(quiet);
      assert.deepEqual(killed(), [], "open while the lead's run that took it goes on");
      pi.lead.settle();
      tick(quiet);
      assert.deepEqual(killed(), [quiet.surface], "closed once that run ended with nothing sent to it");

      const followed = child();
      report(followed, "wo-1");
      const order = handleSubagentSteer({ name: followed.name, kind: "order", message: "one more fix before merge" });
      assert.equal(order.details.messageId, "wo-2");
      pi.lead.settle();
      consumeInbox(followed);
      setOrderState(followed, order.details.messageId, "accepted");
      tick(followed);
      assert.deepEqual(killed(), [quiet.surface], "a follow-up order in that run keeps it open");
      assert.equal(runningMap.get(followed.id), followed, "the same child takes it, no reopen");
      report(followed, order.details.messageId);
      tick(followed);
      pi.lead.settle();
      tick(followed);
      assert.deepEqual(killed(), [quiet.surface, followed.surface], "its next done report closes it after the lead's run");

      const informed = child();
      report(informed, "wo-1");
      handleSubagentSteer({ name: informed.name, kind: "info", message: "FYI" });
      pi.lead.settle();
      consumeInbox(informed);
      tick(informed);
      assert.deepEqual(killed(), [quiet.surface, followed.surface], "an info in that run keeps it open after the child read it");
      assert.equal(informed.autoClosed, undefined);
    } finally {
      runningMap.clear();
      live.ctx = savedCtx;
      tmux.restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
