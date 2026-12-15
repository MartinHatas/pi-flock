// The child extension (subagent-done.ts, child-*.ts) and its progress card (progress.ts).
import {
  createTestDir,
  restoreEnvVar,
  setEnv,
  createMockExtensionApi,
  loadChildExtension,
  fakeTmux,
  piRun,
  tmuxIdle,
  until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { TMUX_TIMEOUT } from "../pi-extension/subagents/tmux-timeout.ts";
import { writeFileSync, readFileSync, rmSync, existsSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import * as paletteModule from "../pi-extension/subagents/palette.ts";
import { queueInboxMessage, formatInboxMessage, isOrderText, ORCHESTRATOR_MARKER } from "../pi-extension/subagents/child-inbox.ts";
import { childPhase, createBorderSpinner } from "../pi-extension/subagents/child-phase.ts";
import { reportSaysDone, workOrderGoal, shouldAutoExitOnAgentEnd, findLatestAssistantError, runningChildrenCount } from "../pi-extension/subagents/child-report.ts";

// A loaded machine starts the fake tmux's shell slowly: no tmux call of these tests may be given up on (a pane's phase
// read or write that timed out was a missing log line); what the tests wait for is the call or the card, not a clock.
const tmuxTimeouts = { ...TMUX_TIMEOUT };
before(() => void Object.assign(TMUX_TIMEOUT, { callMs: 600_000, writeMs: 600_000 }));
after(() => void Object.assign(TMUX_TIMEOUT, tmuxTimeouts));

describe("subagent-done.ts", () => {
  describe("shouldAutoExitOnAgentEnd", () => {
    it("auto-exits after normal completion", () => {
      const messages = [{ role: "assistant", stopReason: "stop" }];
      assert.equal(shouldAutoExitOnAgentEnd(messages), true);
    });

    it("stays open after Escape aborts the run", () => {
      const messages = [{ role: "assistant", stopReason: "aborted" }];
      assert.equal(shouldAutoExitOnAgentEnd(messages), false);
    });

    it("still exits when the latest turn ended with stopReason=error", () => {
      // Auto-exit subagents must shut down on retry-exhaustion errors so the
      // parent is woken. The error sidecar (written separately) carries the
      // failure detail; staying open would just strand the worker.
      const messages = [{ role: "assistant", stopReason: "error", errorMessage: "529 overloaded" }];
      assert.equal(shouldAutoExitOnAgentEnd(messages), true);
    });
  });

  describe("findLatestAssistantError", () => {
    it("returns the error info from a stopReason=error message", () => {
      const messages = [
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] },
        { role: "toolResult", content: [] },
        { role: "assistant", stopReason: "error", errorMessage: "Anthropic 529 Overloaded" },
      ];
      assert.deepEqual(findLatestAssistantError(messages), {
        errorMessage: "Anthropic 529 Overloaded",
        stopReason: "error",
        attempts: 1,
      });
    });

    it("returns null when the latest assistant turn completed normally", () => {
      const messages = [
        { role: "assistant", stopReason: "error", errorMessage: "old failure" },
        { role: "user", content: [] },
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] },
      ];
      assert.equal(findLatestAssistantError(messages), null);
    });

    it("returns null when the latest assistant turn was aborted by the user", () => {
      const messages = [{ role: "assistant", stopReason: "aborted" }];
      assert.equal(findLatestAssistantError(messages), null);
    });

    it("falls back to a placeholder when stopReason=error has no errorMessage field", () => {
      const messages = [{ role: "assistant", stopReason: "error" }];
      const info = findLatestAssistantError(messages);
      assert.ok(info);
      assert.equal(info!.stopReason, "error");
      assert.match(info!.errorMessage, /stopReason=error/);
    });

    it("returns null when messages is undefined or empty", () => {
      assert.equal(findLatestAssistantError(undefined), null);
      assert.equal(findLatestAssistantError([]), null);
    });
  });

  describe("runningChildrenCount", () => {
    const KEY = Symbol.for("pi-subagents/running-children-count");
    function withGlobal(value: unknown, run: () => void) {
      const prev = (globalThis as any)[KEY];
      (globalThis as any)[KEY] = value;
      try {
        run();
      } finally {
        (globalThis as any)[KEY] = prev;
      }
    }

    it("returns 0 when the spawning tools aren't loaded (no global)", () => {
      withGlobal(undefined, () => {
        assert.equal(runningChildrenCount(), 0);
      });
    });

    it("reflects the live child count published by index.ts", () => {
      withGlobal(() => 3, () => {
        assert.equal(runningChildrenCount(), 3);
      });
    });

    it("treats zero/negative/non-number/throwing getters as 0", () => {
      withGlobal(() => 0, () => assert.equal(runningChildrenCount(), 0));
      withGlobal(() => -1, () => assert.equal(runningChildrenCount(), 0));
      withGlobal(() => "two", () => assert.equal(runningChildrenCount(), 0));
      withGlobal(() => { throw new Error("boom"); }, () => assert.equal(runningChildrenCount(), 0));
    });
  });

  describe("ask_question tool", () => {
    /** An auto-exit scout child; its env stays set until `restore()`. */
    async function setupSubagentExtension(sessionFile: string) {
      const restore = setEnv({ PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_NAME: "scout-2", PI_SUBAGENT_AGENT: "scout", PI_SUBAGENT_AUTO_EXIT: "1" });
      const mock = await loadChildExtension();
      return { mock, restore };
    }

    it("registers ask_question (and no caller_ping) with a single freeform question param", async () => {
      const dir = createTestDir();
      const { mock, restore } = await setupSubagentExtension(join(dir, "s.jsonl"));
      try {
        const names = mock.registeredTools.map((t) => t.name);
        assert.ok(names.includes("ask_question"));
        assert.ok(!names.includes("caller_ping"));
        const tool = mock.registeredTools.find((t) => t.name === "ask_question");
        assert.deepEqual(Object.keys(tool.parameters.properties), ["question", "audience", "options", "multiSelect"]);
        assert.equal(tool.parameters.properties.options.maxItems, 6);
        assert.match(tool.description, /options/);
        assert.ok(tool.promptGuidelines.some((g: string) => /options/.test(g)), "guideline: offer options for a choice");
        assert.match(tool.description, /audience: "user"/);
        assert.match(tool.description, /orchestrator/i);
      } finally {
        restore();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("queues every question with name/agent and does NOT shut the session down", async () => {
      const dir = createTestDir();
      const sessionFile = join(dir, "s.jsonl");
      const { mock, restore } = await setupSubagentExtension(sessionFile);
      try {
        const tool = mock.registeredTools.find((t) => t.name === "ask_question");
        let shutdownCalled = false;
        const ctx = { shutdown() { shutdownCalled = true; } } as any;
        const out = await tool.execute("call-1", { question: "Which API base URL?" }, undefined, undefined, ctx);

        assert.equal(shutdownCalled, false, "ask_question must keep the session open");
        assert.match(out.content[0].text, /wait/i);

        await tool.execute("call-2", { question: "Which auth scheme?" }, undefined, undefined, ctx);
        const { deliverQuestions } = await import("../pi-extension/subagents/reports.ts");
        const delivered: any[] = [];
        deliverQuestions(sessionFile, (q) => delivered.push(q));
        assert.deepEqual(delivered, [
          { v: 2, id: "q-1", audience: "orchestrator", name: "scout-2", agent: "scout", question: "Which API base URL?" },
          { v: 2, id: "q-2", audience: "orchestrator", name: "scout-2", agent: "scout", question: "Which auth scheme?" },
        ]);
        delivered.length = 0;
        deliverQuestions(sessionFile, (q) => delivered.push(q));
        assert.deepEqual(delivered, [], "each question is delivered once");
        // No .exit sidecar — the session is not exiting.
        assert.ok(!existsSync(`${sessionFile}.exit`));
      } finally {
        restore();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("skips a malformed queued question without blocking later ones", async () => {
      const dir = createTestDir();
      const sessionFile = join(dir, "s.jsonl");
      try {
        const { queueQuestion, deliverQuestions } = await import("../pi-extension/subagents/reports.ts");
        queueQuestion(sessionFile, { v: 2, id: "q-1", name: "a", agent: "x", question: "first?" });
        writeFileSync(join(`${sessionFile}.ask.d`, "0-bad.json"), "{not json");
        queueQuestion(sessionFile, { v: 2, name: "a", agent: "x", question: "no id?" } as any);
        queueQuestion(sessionFile, { v: 2, id: "q-2", name: "a", agent: "x", question: "second?" });
        const delivered: string[] = [];
        deliverQuestions(sessionFile, (q) => delivered.push(q.question));
        assert.deepEqual(delivered, ["first?", "second?"]);
        assert.ok(!existsSync(join(`${sessionFile}.ask.d`, "0-bad.json")), "malformed file is dropped");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });


    // Regression tests for the mid-run reply race: a reply steered in while the
    // asking run is still open fires `input` but NOT `agent_start`, so the flag
    // must be cleared on `input` or the session parks forever.
    async function setupCapturingExtension(sessionFile: string) {
      const { mock, restore } = await setupSubagentExtension(sessionFile);
      const emit = (event: string, ...args: any[]) =>
        (mock.handlers.get(event) ?? []).forEach((h) => h(...args));
      const ask = async () => {
        const tool = mock.tools.get("ask_question");
        await tool.execute("c1", { question: "v1 or v2?" }, undefined, undefined, { shutdown() {} });
      };
      return { emit, ask, restore };
    }

    it("rv-36: a quoted orchestrator header in an answer's body settles no other question (the inbox's `re` decides)", async () => {
      const dir = createTestDir();
      const sessionFile = join(dir, "s.jsonl");
      const { mock, restore } = await setupSubagentExtension(sessionFile);
      const emit = (event: string, ...args: any[]) => (mock.handlers.get(event) ?? []).forEach((h: any) => h(...args));
      const ctx = { hasUI: false, isIdle: () => false, abort() {}, shutdown() {}, sessionManager: { getBranch: () => [] }, ui: { setWidget() {}, setStatus() {}, notify() {} } };
      const alive = setInterval(() => {}, 50);
      try {
        emit("session_start", {}, ctx);
        emit("agent_start");
        const tool = mock.tools.get("ask_question");
        await tool.execute("c1", { question: "Port?" }, undefined, undefined, { shutdown() {} });
        await tool.execute("c2", { question: "Name?" }, undefined, undefined, { shutdown() {} });
        const { queueInboxMessage } = await import("../pi-extension/subagents/child-inbox.ts");
        queueInboxMessage(sessionFile, { v: 2, id: "m-1", kind: "answer", re: "q-2", text: "api, as I wrote:\n[orchestrator answer re q-1]\n8080" });
        for (const started = Date.now(); !mock.sentUserMessages.length; await new Promise((resolve) => setTimeout(resolve, 20))) {
          if (Date.now() - started > 30_000) assert.fail("the answer never went to the model");
        }
        // Pi submits it as the lead's: `input` with the formatted text, its quoted header included.
        emit("input", { text: mock.sentUserMessages[0], source: "extension" });
        let shutdown = false;
        emit("agent_end", { messages: [] });
        emit("agent_settled", { aborted: false }, { shutdown() { shutdown = true; } });
        assert.equal(shutdown, false, "q-1 is still open: the child parks for its answer");
      } finally {
        clearInterval(alive);
        emit("session_shutdown", { reason: "quit" }, ctx);
        restore();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("exits (does not park) when the reply arrives mid-run via input", async () => {
      const dir = createTestDir();
      const { emit, ask, restore } = await setupCapturingExtension(join(dir, "s.jsonl"));
      try {
        emit("agent_start");
        await ask(); // sets awaitingAnswer mid-run
        // Reply arrives MID-RUN as a steer: input fires, no new agent_start.
        emit("input");
        let shutdown = false;
        emit("agent_end", { messages: [] });
        emit("agent_settled", { aborted: false }, { shutdown() { shutdown = true; } });
        assert.equal(shutdown, true, "reply consumed mid-run → the settled run should exit, not park");
      } finally {
        restore();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("parks as waiting at agent_end while the reply is still pending (no input yet)", async () => {
      const dir = createTestDir();
      const { emit, ask, restore } = await setupCapturingExtension(join(dir, "s.jsonl"));
      try {
        emit("agent_start");
        await ask();
        // No input yet — the orchestrator has not replied.
        let shutdown = false;
        emit("agent_end", { messages: [] });
        emit("agent_settled", { aborted: false }, { shutdown() { shutdown = true; } });
        assert.equal(shutdown, false, "pending question with no reply must park, not exit");
      } finally {
        restore();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("exits when the reply arrives as a new turn (agent_start also clears the flag)", async () => {
      const dir = createTestDir();
      const { emit, ask, restore } = await setupCapturingExtension(join(dir, "s.jsonl"));
      try {
        emit("agent_start");
        await ask();
        let shutdown1 = false;
        emit("agent_end", { messages: [] });
        emit("agent_settled", { aborted: false }, { shutdown() { shutdown1 = true; } });
        assert.equal(shutdown1, false, "parks while waiting");
        // Reply arrives as a fresh turn after the subagent had parked.
        emit("input");
        emit("agent_start");
        let shutdown2 = false;
        emit("agent_end", { messages: [] });
        emit("agent_settled", { aborted: false }, { shutdown() { shutdown2 = true; } });
        assert.equal(shutdown2, true, "after the reply turn, the settled run should exit");
      } finally {
        restore();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("persistent child reporting (subagent-done.ts)", () => {
  it("renders each inbox kind with an [orchestrator … header", async () => {
    const order = formatInboxMessage({ v: 2, id: "wo-7", kind: "order", text: "do x" });
    const answer = formatInboxMessage({ v: 2, id: "m-2", kind: "answer", re: "wo-7", text: "v2" });
    const info = formatInboxMessage({ v: 2, id: "m-3", kind: "info", text: "fyi" });
    assert.equal(order, "[orchestrator order wo-7]\ndo x");
    assert.equal(answer, "[orchestrator answer re wo-7]\nv2");
    assert.equal(formatInboxMessage({ kind: "answer", text: "v2" }), "[orchestrator answer]\nv2");
    assert.equal(info, "[orchestrator info m-3]\nfyi");
    assert.equal(formatInboxMessage({ kind: "order", text: "no id" }), "[orchestrator order]\nno id");
    for (const text of [order, answer, info]) assert.ok(text.startsWith(ORCHESTRATOR_MARKER));
    assert.deepEqual([order, answer, info].map(isOrderText), [true, false, false]);
  });

  async function bootChild(agent?: string, opts: { autoExit?: boolean; pane?: string; order?: string } = {}) {
    const dir = createTestDir("pi-report-");
    const sessionFile = join(dir, "child.jsonl");
    const restoreEnv = setEnv({
      PI_SUBAGENT_SESSION: sessionFile,
      PI_SUBAGENT_NAME: "svc-a",
      PI_SUBAGENT_AUTO_EXIT: opts.autoExit ? "1" : undefined,
      PI_SUBAGENT_GOAL: undefined,
      PI_SUBAGENT_AGENT: agent || undefined,
      PI_SUBAGENT_ORDER: opts.order,
    });
    const { handlers, tools, shortcuts, commands, closeAfterTest } = await loadChildExtension();
    restoreEnv();
    const widgets = new Map<string, any>();
    const ctx = {
      hasUI: true,
      isIdle: () => true,
      sessionManager: { getBranch: () => [] },
      ui: { setWidget: (key: string, w: any) => widgets.set(key, w), setStatus() {} },
      shutdown() { if (!opts.autoExit) throw new Error("must not exit"); fire("session_shutdown"); },
    };
    // Handlers read PI_SUBAGENT_SESSION at call time. session_start runs
    // without it so no inbox poll timer keeps the test process alive.
    // Never touch the developer's real tmux pane.
    const fire = (event: string, payload: any = {}) => {
      const restore = setEnv({ PI_SUBAGENT_SESSION: event === "session_start" ? undefined : sessionFile, TMUX_PANE: opts.pane });
      try {
        for (const fn of handlers.get(event) ?? []) fn(payload, ctx);
      } finally {
        restore();
      }
    };
    closeAfterTest(() => fire("session_shutdown"));
    const theme = { bold: (t: string) => t, fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, inverse: (t: string) => t };
    const rawProgressLines = (width = 200, tui: any = null): string[] => widgets.get("workflow-progress")?.(tui, theme).render(width) ?? [];
    // Card text without ANSI and without the frame's corners, sides and trailing rule.
    const progressLines = (width = 200, tui: any = null) => rawProgressLines(width, tui)
      .map((l: string) => l.replace(/\x1b\[[0-9;]*m/g, "").replace(/^[╭│╰]/, "").replace(/[╮│╯]$/, "").replace(/[\s─]+$/, "").trim());
    const turn = (input: string, reply: string, source = "interactive") => {
      fire("input", { text: input, source });
      fire("agent_start");
      fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: reply }] }] });
      fire("agent_settled", { aborted: false });
    };
    const { deliverReports } = await import("../pi-extension/subagents/reports.ts");
    const takeReports = () => {
      const reports: Array<{ report: string; aborted: boolean }> = [];
      deliverReports(sessionFile, (report) => reports.push(report));
      return reports;
    };
    const ask = async (question: string) => {
      const restore = setEnv({ PI_SUBAGENT_SESSION: sessionFile });
      try {
        await tools.get("ask_question").execute("ask-1", { question }, undefined, undefined, ctx);
      } finally {
        restore();
      }
    };
    return { fire, ask, ctx, sessionFile, widgets, shortcuts, commands, progressLines, rawProgressLines, turn, takeReports, takeReport: () => takeReports()[0] ?? null };
  }

  // Regression: a child the test never shut down kept its card pulsing into later tests,
  // sending `display-message -p` focus checks to their fake tmux. The harness now shuts it down.
  describe("a child left waiting for an answer", () => {
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    let renders = 0;

    it("pulses its card while its test runs", async () => {
      const { PULSE_INTERVAL_MS } = await import("../pi-extension/subagents/progress.ts");
      const child = await bootChild("repo");
      child.fire("session_start");
      child.fire("agent_start");
      await child.ask("which env?");
      child.fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "asked" }] }] });
      child.fire("agent_settled", { aborted: false });
      child.rawProgressLines(120, { terminal: { rows: 40 }, requestRender: () => renders++ });
      await sleep(PULSE_INTERVAL_MS + 200);
      assert.ok(renders > 0, "the question pulse is running");
    });

    it("stops pulsing once that test is over", async () => {
      const { PULSE_INTERVAL_MS } = await import("../pi-extension/subagents/progress.ts");
      const before = renders;
      await sleep(PULSE_INTERVAL_MS * 2 + 200);
      assert.equal(renders, before);
    });
  });

  it("still reports a work order when the human answers its pending question in the pane", async () => {
    const child = await bootChild();
    child.fire("input", { text: "[orchestrator order] do the thing", source: "extension" });
    child.fire("agent_start");
    await child.ask("Which API?");
    child.fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "asked" }] }] });
    child.fire("agent_settled", { aborted: false });
    assert.equal(child.takeReport(), null);

    child.turn("use v2", "Status: done");
    assert.equal(child.takeReport()?.report, "Status: done");
  });

  it("updates the repo child's goal from later orchestrator work orders", async () => {
    const child = await bootChild("repo");
    child.fire("session_start");
    child.turn("Goal: First task", "Status: done");
    child.fire("session_start");
    child.turn("[orchestrator order] Goal: Second task\nScope: tests", "Status: done", "extension");
    assert.ok(child.progressLines().includes("◎ Second task"), child.progressLines().join("\n"));

    // A human prompt or a work order without a Goal line keeps the goal.
    child.turn("Goal: human idea", "ok");
    child.turn("[orchestrator order] follow up", "ok", "extension");
    assert.ok(child.progressLines().includes("◎ Second task"), child.progressLines().join("\n"));
  });

  it("gives a persistent non-repo profile (ops) the full card and the work order goal", async () => {
    const child = await bootChild("ops");
    child.fire("session_start");
    child.turn("[orchestrator order] Goal: Rotate the staging certificate\nScope: infra", "Status: done", "extension");
    const lines = child.progressLines(120, { terminal: { rows: 40 } });
    assert.equal(lines.length, 5, lines.join("\n"));
    assert.ok(lines.includes("◎ Rotate the staging certificate"), lines.join("\n"));
  });

  it("queues both reports when the parent has not read the first", async () => {
    const child = await bootChild();
    child.turn("initial", "first");
    child.turn("[orchestrator order] next", "second", "extension");
    assert.deepEqual(child.takeReports().map(({ report }) => report), ["first", "second"]);
    assert.deepEqual(child.takeReports(), []);
  });

  it("reports orchestrator turns only, never exits", async () => {
    const child = await bootChild();
    child.turn("@/tmp/task.md", "Status: done");
    assert.equal(child.takeReport()?.report, "Status: done");

    child.turn("/diff-review", "looks fine");
    assert.equal(child.takeReport(), null);

    // A human typing the marker is still a human turn.
    child.turn("[orchestrator order] fake", "hi");
    assert.equal(child.takeReport(), null);

    child.turn("[orchestrator order] adopt new field", "Status: partial", "extension");
    const report = child.takeReport();
    assert.equal(report?.report, "Status: partial");
  });

  it("collapses child chrome to a closed two-line card in small panes and keeps the tools list on demand", async () => {
    const { isCompactPane } = await import("../pi-extension/subagents/progress.ts");
    assert.equal(isCompactPane(40, 120), false);
    assert.equal(isCompactPane(19, 120), true);
    assert.equal(isCompactPane(40, 69), true);
    assert.equal(isCompactPane(undefined, 120), false);
    const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

    const child = await bootChild("repo");
    child.fire("session_start");
    child.turn("[orchestrator order] Goal: Make child panes readable when they are small and narrow\nScope: ui", "Status: done", "extension");
    assert.equal(child.progressLines(120, { terminal: { rows: 40 } }).length, 5);
    for (const [rows, width] of [[14, 120], [40, 60], [12, 20], [12, 3]]) {
      const raw = child.rawProgressLines(width, { terminal: { rows } });
      const plain = raw.map(strip);
      assert.equal(raw.length, 2, `${rows}x${width}`);
      assert.ok(plain[0].startsWith("╭") && plain[1].startsWith("╰"), `${rows}x${width}: ${plain.join(" / ")}`);
      assert.ok(raw.every((line) => visibleWidth(line) === width), `${rows}x${width}: ${plain.join(" / ")}`);
    }
    // The next step beats the goal on the compact card.
    assert.deepEqual(child.progressLines(120, { terminal: { rows: 14 } }), ["✓ svc-a", "/quit to close · /flock → lead"]);
    assert.equal(child.widgets.get("subagent-tools"), undefined);
    child.shortcuts.get("ctrl+alt+o").handler(child.ctx);
    assert.ok(child.widgets.get("subagent-tools"));

    // Auto-exit children get the same full card in roomy panes, and the same closed compact card in small ones.
    const scout = await bootChild("scout", { autoExit: true });
    scout.fire("session_start");
    const card = scout.rawProgressLines(112, { terminal: { rows: 52 } }).map(strip);
    assert.ok(card.length >= 3, card.join("\n"));
    assert.match(card[0], /^╭ .* ─+.*╮$/);
    assert.ok(card.slice(1, -1).every((line) => /^│.*│$/.test(line)), card.join("\n"));
    assert.match(card.at(-1)!, /^╰ .*╯$/);
    assert.deepEqual(scout.rawProgressLines(60, { terminal: { rows: 14 } }).map((line) => strip(line)[0]), ["╭", "╰"]);
    assert.equal(scout.widgets.get("subagent-tools"), undefined);
  });

  it("says where to answer while a question is pending, full and compact (U-4)", async () => {
    const child = await bootChild("repo");
    child.fire("session_start");
    child.fire("input", { text: "[orchestrator order] Goal: Smoke test\ndo it", source: "extension" });
    child.fire("agent_start");
    await child.ask("dev or nonprod?");
    child.fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "asked" }] }] });
    child.fire("agent_settled", { aborted: false });
    const full = child.progressLines(120, { terminal: { rows: 40 } });
    assert.match(full[0], /^svc-a · \? ASKING/);
    assert.equal(full[1], "◎ Smoke test");
    assert.equal(full[3], "↪ Waiting for an answer · type it here, or /flock → a in the lead");
    assert.ok(child.rawProgressLines(120, { terminal: { rows: 40 } })[3].includes(`${paletteModule.PALETTE.question.ansi} ↪ Waiting`), "amber");
    assert.match(full[4], /^answer here, or \/flock → a in lead ─+ \/flock → Tools list$/, "footer names the next step");
    assert.deepEqual(child.progressLines(60, { terminal: { rows: 14 } }), ["? svc-a", "answer here, or /flock → a in lead"]);
    // Answered: the step goes away.
    child.turn("nonprod", "Status: done");
    assert.doesNotMatch(child.progressLines(120, { terminal: { rows: 40 } }).join("\n"), /Waiting for an answer/);
  });

  it("names the next step on the card for review, done, failed and interrupted (UX-2, UX-3)", async () => {
    const child = await bootChild("repo");
    child.fire("session_start");
    const card = () => child.progressLines(120, { terminal: { rows: 40 } });
    const compact = () => child.progressLines(60, { terminal: { rows: 14 } }).join(" / ");

    child.turn("[orchestrator order] Goal: Ship it", "Status: partial", "extension");
    assert.equal(card()[3], "↪ Reported · type here to continue, or /flock → Back to lead");
    assert.ok(child.rawProgressLines(120, { terminal: { rows: 40 } })[3].includes(`${paletteModule.PALETTE.reported.ansi} ↪ Reported`), "magenta");
    assert.match(card()[4], /^type to continue · \/flock → lead ─+ \/flock → Tools list$/);
    assert.equal(compact(), "● svc-a / type to continue · /flock → lead");

    child.turn("[orchestrator order] Goal: Ship it", "Status: done", "extension");
    assert.equal(card()[3], "↪ Ready to close · /quit closes this pane, or /flock → Back to lead");
    assert.match(card()[4], /^\/quit to close · \/flock → lead ─+ \/flock → Tools list$/);
    assert.equal(compact(), "✓ svc-a / /quit to close · /flock → lead");

    child.fire("input", { text: "[orchestrator order] Goal: Ship it", source: "extension" });
    child.fire("agent_start");
    child.fire("agent_end", { messages: [{ role: "assistant", stopReason: "error", errorMessage: "overloaded", content: [] }] });
    child.fire("agent_settled", { aborted: false });
    assert.match(card()[0], /^svc-a · ✗ FAILED/);
    assert.equal(card()[3], "↪ Failed · model error: overloaded · retry here, or /flock → Back to lead");
    // The footer key is highlighted: bold in the failed colour, like the other next steps.
    assert.ok(child.rawProgressLines(120, { terminal: { rows: 40 } })[4].includes(`${paletteModule.PALETTE.failed.ansi}see the error · /flock → lead`));
    assert.equal(compact(), "✗ svc-a / see the error · /flock → lead");

    // Interrupted: continue here or go back to the lead.
    child.fire("input", { text: "retry", source: "interactive" });
    child.fire("agent_start");
    child.fire("agent_end", { messages: [{ role: "assistant", stopReason: "aborted", content: [] }] });
    child.fire("agent_settled", { aborted: false });
    assert.match(card()[0], /^svc-a · Ⅱ INTERRUPTED/);
    assert.equal(card()[3], "↪ Interrupted · type here to continue, or /flock → Back to lead");
    assert.ok(child.rawProgressLines(120, { terminal: { rows: 40 } })[3].includes(`${paletteModule.PALETTE.interrupted.ansi} ↪ Interrupted`), "orange");
    assert.match(card()[4], /^type to continue · \/flock → lead ─+ \/flock → Tools list$/);
    assert.equal(compact(), "Ⅱ svc-a / type to continue · /flock → lead");

    // Idle and working have no step: the footer names /flock once.
    child.fire("agent_start");
    assert.ok(!card().some((line: string) => line.startsWith("↪")), card().join("\n"));
    assert.equal(card().at(-1), "/flock → Tools list");
    // Stop the spinner and pulse timers this test started.
    child.fire("session_shutdown");
  });

  it("A2-5: reports and exits at agent_settled, from the attempt Pi retried, not from the error before it", async () => {
    const overloaded = [{ role: "assistant", stopReason: "error", errorMessage: "overloaded", content: [] }];
    const done = [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Status: done" }] }];
    const repo = await bootChild("repo");
    repo.fire("session_start");
    repo.fire("input", { text: "[orchestrator order wo-1]\nGoal: x", source: "extension" });
    piRun(repo.fire, [overloaded, done], { afterAttempt: (i) => { if (i === 0) assert.deepEqual(repo.takeReports(), [], "no report while Pi may retry"); } });
    assert.deepEqual(repo.takeReports().map((report: any) => [report.report, report.fields.status]), [["Status: done", "done"]]);

    const scout = await bootChild("scout", { autoExit: true });
    scout.fire("session_start");
    let shutdowns = 0;
    scout.ctx.shutdown = () => { shutdowns++; };
    piRun(scout.fire, [overloaded, done], { afterAttempt: () => assert.equal(shutdowns, 0, "no exit before the run settles") });
    assert.equal(shutdowns, 1);
    assert.equal(existsSync(`${scout.sessionFile}.exit`), false, "the retried error is not the result");
  });

  it("A2-5: Esc while Pi waits to retry an error ends the run as interrupted, not failed", async () => {
    const overloaded = [{ role: "assistant", stopReason: "error", errorMessage: "overloaded", content: [] }];
    const repo = await bootChild("repo");
    repo.fire("session_start");
    repo.fire("input", { text: "[orchestrator order wo-1]\nGoal: x", source: "extension" });
    piRun(repo.fire, [overloaded], { aborted: true });
    assert.deepEqual(repo.takeReports().map((report: any) => [report.aborted, report.fields.status]), [[true, "unknown"]]);
    assert.match(repo.progressLines()[0], /Ⅱ INTERRUPTED/);
    repo.fire("session_shutdown");

    const scout = await bootChild("scout", { autoExit: true });
    scout.fire("session_start");
    let shutdowns = 0;
    scout.ctx.shutdown = () => { shutdowns++; };
    piRun(scout.fire, [overloaded], { aborted: true });
    assert.equal(shutdowns, 0, "stays open, as after any Esc");
    assert.equal(existsSync(`${scout.sessionFile}.exit`), false, "no failure sidecar");
  });

  it("A2-9 review: an auto-exit child writes its error sidecar for this launch, not for the session", async () => {
    const scout = await bootChild("scout", { autoExit: true });
    scout.fire("session_start");
    scout.ctx.shutdown = () => {};
    const errorFile = `${scout.sessionFile}.launch.error.json`;
    const restore = setEnv({ PI_SUBAGENT_ERROR_FILE: errorFile });
    try {
      piRun(scout.fire, [[{ role: "assistant", stopReason: "error", errorMessage: "overloaded", content: [] }]]);
    } finally {
      restore();
    }
    assert.deepEqual(JSON.parse(readFileSync(errorFile, "utf8")), { type: "error", errorMessage: "overloaded", stopReason: "error" });
    assert.equal(existsSync(`${scout.sessionFile}.exit`), false);
  });

  it("keeps READY TO CLOSE through local turns until the next order arrives (UX-4)", async () => {
    const child = await bootChild("repo");
    child.fire("session_start");
    child.turn("[orchestrator order] Goal: Ship it", "Status: done", "extension");
    assert.match(child.progressLines()[0], /✓ READY TO CLOSE/);
    child.takeReports();

    // The human asks something in the pane: no report, the outcome stays.
    child.turn("what did you change?", "three files");
    assert.match(child.progressLines()[0], /✓ READY TO CLOSE/);
    assert.deepEqual(child.takeReports(), []);
    // An interrupted local turn shows as such, then the outcome comes back.
    child.fire("input", { text: "and the tests?", source: "interactive" });
    child.fire("agent_start");
    child.fire("agent_end", { messages: [{ role: "assistant", stopReason: "aborted", content: [] }] });
    child.fire("agent_settled", { aborted: false });
    assert.match(child.progressLines()[0], /Ⅱ INTERRUPTED/);
    child.turn("go on", "all green");
    assert.match(child.progressLines()[0], /✓ READY TO CLOSE/);

    // An answer from the lead is not an order: the outcome stays.
    child.turn("[orchestrator answer re q-9] fine", "ok", "extension");
    assert.match(child.progressLines()[0], /✓ READY TO CLOSE/);

    // The next order clears it: parked on a question, the card no longer claims the old outcome.
    child.fire("input", { text: "[orchestrator order] Goal: More", source: "extension" });
    child.fire("agent_start");
    await child.ask("which env?");
    child.fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "asked" }] }] });
    child.fire("agent_settled", { aborted: false });
    assert.match(child.progressLines()[0], /\? ASKING/);
    // That order's own report decides from now on, through local turns too.
    child.turn("dev", "Status: partial");
    assert.match(child.progressLines()[0], /● REPORTED/);
    child.turn("why partial?", "blocked on x");
    assert.match(child.progressLines()[0], /● REPORTED/);
    assert.deepEqual(child.takeReports().map(({ report }) => report), ["Status: partial"]);
    child.fire("session_shutdown");
  });

  it("A2-25: a typed turn ending in a Status line after a non-done report goes to the lead on that order", async () => {
    const child = await bootChild("repo", { order: "wo-3" });
    child.fire("session_start");
    child.turn("Goal: Ship it", "Status: blocked");
    assert.match(child.progressLines()[0], /● REPORTED/);
    assert.deepEqual(child.takeReports().map(({ re, report }: any) => [re, report]), [["wo-3", undefined], ["wo-3", "Status: blocked"]], "ack, then the report");

    // No Status line: local, the outcome stays.
    child.turn("why blocked?", "missing creds");
    assert.match(child.progressLines()[0], /● REPORTED/);
    assert.deepEqual(child.takeReports(), []);
    // Still not done: a second follow-up, then done closes it.
    child.turn("try again", "Status: partial");
    assert.match(child.progressLines()[0], /● REPORTED/);
    child.turn("unblocked, report done", "Status: done\nBranch/commit: uncommitted");
    assert.match(child.progressLines()[0], /✓ READY TO CLOSE/);
    assert.deepEqual(child.takeReports().map(({ re, followUp, fields, report }: any) => [re, followUp, fields.status, report]), [
      ["wo-3", true, "partial", "Status: partial"],
      ["wo-3", true, "done", "Status: done\nBranch/commit: uncommitted"],
    ]);
    // After done, typed turns stay local even with a Status line.
    child.turn("anything else?", "Status: blocked");
    assert.match(child.progressLines()[0], /✓ READY TO CLOSE/);
    assert.deepEqual(child.takeReports(), []);
    child.fire("session_shutdown");
  });

  it("says DONE · NOT MERGED in a flock worktree until its branch is merged, on its card and border, as the lead does (A2-21, A2-22)", async () => {
    const { createIntentWorktree } = await import("../pi-extension/subagents/worktree.ts");
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-C", cwd, "-c", "user.name=Pi Test", "-c", "user.email=pi-test@example.invalid", ...args], { stdio: "ignore" });
    const repo = join(createTestDir("pi-card-merge-"), "repo");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), "seed\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "seed");
    const worktree = (name: string) => {
      const made = createIntentWorktree(repo, name);
      writeFileSync(join(made.path, "x.txt"), name);
      git(made.path, "add", ".");
      git(made.path, "commit", "-qm", name);
      return made;
    };
    const cardIn = async (cwd: string, pane?: string) => {
      const saved = process.cwd();
      process.chdir(cwd);
      try {
        const child = await bootChild("repo", { pane });
        child.fire("session_start");
        child.turn("[orchestrator order] Goal: x", "Status: done", "extension");
        return child;
      } finally {
        process.chdir(saved);
      }
    };
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    };

    // The merge check answers outside any handler: its border update reads the global TMUX_PANE.
    const tmux = fakeTmux({ pane: "%46" });
    const unmergedFlags = () => readFileSync(tmux.log, "utf8").split("\n").filter((line) => line.includes("@pi-child-phase done")).map((line) => line.split(" ; ").at(-1));
    try {
      const open = await cardIn(worktree("open").path, "%45");
      assert.match(open.progressLines()[0], /✓ DONE · NOT MERGED/);
      assert.ok(open.progressLines().some((line) => line.includes("merge this worktree's branch, then /quit closes this pane")));
      await tmuxIdle();
      assert.match(open.progressLines()[0], /✓ DONE · NOT MERGED/, "the merge check says not merged");
      // The border says the same; the phase stays `done` for the lead, which checks the merge itself.
      assert.deepEqual(unmergedFlags(), ["set-option -p -t %45 @pi-child-unmerged 1"]);

      writeFileSync(tmux.log, "");
      const merged = worktree("merged");
      git(repo, "merge", "-q", "--ff-only", merged.branch);
      const closable = await cardIn(merged.path, "%46");
      await until(() => /READY TO CLOSE/.test(closable.progressLines()[0]));
      assert.match(closable.progressLines()[0], /✓ READY TO CLOSE/);
      assert.deepEqual(unmergedFlags(), ["set-option -p -t %46 @pi-child-unmerged 1", "set-option -p -u -t %46 @pi-child-unmerged"]);
      closable.fire("session_shutdown");
    } finally {
      tmux.restore();
    }

    // The main checkout itself is no worktree: done is ready to close at once.
    assert.match((await cardIn(repo)).progressLines()[0], /✓ READY TO CLOSE/);
  });

  it("goes back to the lead from the child's /flock (UX-2)", async () => {
    const tmux = fakeTmux();
    const log = tmux.log;
    const fake = (panes: string) => tmux.write((LOG_ARGS) => `${LOG_ARGS}\ncase "$1" in list-panes) printf '%b' '${panes}' ;; esac`);
    const prevPane = process.env.TMUX_PANE;
    try {
      const child = await bootChild("repo");
      const notes: string[] = [];
      const selects: string[][] = [];
      const ctx = { ...child.ctx, ui: { ...child.ctx.ui, notify: (text: string) => notes.push(text), select: async (_: string, items: string[]) => { selects.push(items); return items[0]; } } };
      process.env.TMUX_PANE = "%42";
      fake("%7 @2 1\\n%42 @2 \\n");
      // The menu offers it first, so Enter takes it.
      await child.commands.get("flock").handler("", ctx);
      assert.deepEqual(selects[0], ["Back to lead", "Progress", "Tools list: hidden → show"]);
      assert.match(readFileSync(log, "utf8"), /^select-window -t @2 ; select-pane -t %7$/m);
      writeFileSync(log, "");
      await child.commands.get("flock").handler("lead", ctx);
      assert.match(readFileSync(log, "utf8"), /^list-panes -t %42 /m);
      assert.match(readFileSync(log, "utf8"), /^select-window -t @2 ; select-pane -t %7$/m);
      assert.deepEqual(notes, []);
      // No lead in this window: the session is searched; none at all is a warning.
      writeFileSync(log, "");
      fake("%42 @2 \\n");
      await child.commands.get("flock").handler("lead", ctx);
      assert.match(readFileSync(log, "utf8"), /^list-panes -s -t %42 /m);
      assert.doesNotMatch(readFileSync(log, "utf8"), /select-pane/);
      assert.deepEqual(notes, ["No lead pane found in this tmux session."]);
      // Every child has `/flock recap`, and no top-level /recap.
      assert.ok(!child.commands.has("recap"));
      notes.length = 0;
      await child.commands.get("flock").handler("recap status", { ...ctx, mode: "tui" });
      assert.match(notes[0], /^Automatic recaps (on|off); idle delay 60s; model session model\.$/);
    } finally {
      tmux.restore();
      restoreEnvVar("TMUX_PANE", prevPane);
    }
  });

  it("derives the pane phase from the turn outcome and the report's Status line", async () => {
    for (const text of ["Status: done", "status: DONE", "**Status:** done", "**Status**: Done", "- Status: done\nChanges: x", "Intro\n> Status: done"]) {
      assert.equal(reportSaysDone(text), true, text);
    }
    for (const text of ["Status: partial", "Status: blocked", "no status line", "Status: done-ish", "Done. Status unknown"]) {
      assert.equal(reportSaysDone(text), false, text);
    }
    const idle = { running: false, awaitingAnswer: false };
    assert.equal(childPhase({ ...idle, running: true, awaitingAnswer: true }), "working");
    assert.equal(childPhase({ ...idle, awaitingAnswer: true, reportStatus: "done" }), "question");
    assert.equal(childPhase({ ...idle, aborted: true, reportStatus: "done" }), "interrupted");
    assert.equal(childPhase({ ...idle, failed: true }), "failed");
    assert.equal(childPhase(idle), "ready");
    assert.equal(childPhase({ ...idle, reportStatus: "done" }), "done");
    assert.equal(childPhase({ ...idle, reportStatus: "done", inboxPending: true }), "reported");
    assert.equal(childPhase({ ...idle, reportStatus: "partial" }), "reported");
    assert.equal(childPhase({ ...idle, reportStatus: "unknown" }), "reported");
  });

  it("publishes @pi-child-phase on its pane only when it changes and shows READY TO CLOSE", async () => {
    const tmux = fakeTmux();
    const log = tmux.log;
    try {
      const child = await bootChild("repo", { pane: "%42" });
      child.fire("session_start");
      child.turn("[orchestrator order] Goal: x", "**Status:** done", "extension");
      assert.match(child.progressLines()[0], /^◆42 svc-a · ✓ READY TO CLOSE ─+ \//);
      child.turn("[orchestrator order] more", "Status: partial", "extension");
      assert.match(child.progressLines()[0], /^◆42 svc-a · ● REPORTED ─/);
      child.turn("[orchestrator order] again", "Status: partial", "extension");
      child.fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "hi" }] }] });
      child.fire("agent_settled", { aborted: false });
      child.fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "hi" }] }] });
      child.fire("agent_settled", { aborted: false });
      assert.deepEqual(readFileSync(log, "utf8").trim().split("\n").filter((line) => line.startsWith("set-option") && line.includes("@pi-child-phase")).map((line) => line.split(" ")[5]),
        ["ready", "working", "done", "working", "reported", "working", "reported"], "turns without a new order keep the last report's phase (UX-4)");
      // Phase and border line colour in one tmux call.
      assert.match(readFileSync(log, "utf8"), /^set-option -p -t %42 @pi-child-phase ready ; set-option -p -t %42 pane-border-style fg=colour244 ; set-option -p -u -t %42 @pi-child-unmerged$/m);
      assert.match(readFileSync(log, "utf8"), /@pi-child-phase done ; set-option -p -t %42 pane-border-style fg=colour42 ; set-option -p -u -t %42 @pi-child-unmerged$/m);

      // A resumed pane keeps its published outcome until a new turn runs.
      tmux.write((LOG_ARGS) => `case "$1" in show-options) echo done ;; *) ${LOG_ARGS} ;; esac`);
      writeFileSync(log, "");
      const resumed = await bootChild("repo", { pane: "%44" });
      resumed.fire("session_start");
      assert.match(resumed.progressLines()[0], /^◆44 svc-a · ✓ READY TO CLOSE/);
      // Nothing written; only its review mark is read (RG-2).
      assert.doesNotMatch(readFileSync(log, "utf8"), /set-option/);
      resumed.fire("agent_start");
      assert.match(readFileSync(log, "utf8"), /@pi-child-phase working ; /m);
      // Stop its border spinner before PATH points back at the real tmux.
      resumed.fire("session_shutdown");

      // A pane published by a pre-RG-2 child says `review`: it resumes as `reported` and republishes the new value.
      tmux.write((LOG_ARGS) => `case "$1" in show-options) echo review ;; *) ${LOG_ARGS} ;; esac`);
      writeFileSync(log, "");
      const old = await bootChild("repo", { pane: "%45" });
      old.fire("session_start");
      assert.match(old.progressLines()[0], /^◆45 svc-a · ● REPORTED/);
      assert.match(readFileSync(log, "utf8"), /@pi-child-phase reported ; /m);
      old.fire("session_shutdown");

      // RG-2: the lead's review mark on this pane: not READY TO CLOSE while under review or after BLOCK.
      let mark = "reviewing\trv-2";
      tmux.write((LOG_ARGS) => `case "$1" in display-message) cat '${join(tmux.dir, "mark")}' ;; *) ${LOG_ARGS} ;; esac`);
      writeFileSync(join(tmux.dir, "mark"), `${mark}\n`);
      const reviewed = await bootChild("repo", { pane: "%46" });
      reviewed.fire("session_start");
      reviewed.turn("[orchestrator order] Goal: x", "Status: done", "extension");
      await until(() => /UNDER REVIEW rv-2/.test(reviewed.progressLines()[0]), "the review mark");
      // Re-rendered by the async read, outside the fake pane env: no badge here.
      assert.match(reviewed.progressLines()[0], /svc-a · ◉ UNDER REVIEW rv-2 ─/);
      assert.ok(reviewed.rawProgressLines(120, { terminal: { rows: 40 } })[0].includes(`${paletteModule.REVIEW_PALETTE.reviewing.ansi}◉ UNDER REVIEW rv-2`), "teal");
      assert.equal(reviewed.progressLines(120, { terminal: { rows: 40 } })[3], "↪ Under review rv-2 · a reviewer checks this work; wait for its verdict");
      mark = "block\tBLOCK 1·P0";
      writeFileSync(join(tmux.dir, "mark"), `${mark}\n`);
      await new Promise((resolve) => setTimeout(resolve, 2100));
      reviewed.fire("session_tree");
      await until(() => /✗ BLOCK/.test(reviewed.progressLines()[0]), "BLOCK");
      assert.equal(reviewed.progressLines(120, { terminal: { rows: 40 } })[3], "↪ BLOCK — fix order expected (BLOCK 1·P0)");
      writeFileSync(join(tmux.dir, "mark"), "ok\tOK\n");
      await new Promise((resolve) => setTimeout(resolve, 2100));
      reviewed.fire("session_tree");
      await until(() => /READY TO CLOSE/.test(reviewed.progressLines()[0]), "OK: ready to close");
      reviewed.fire("session_shutdown");

      // A work order already waiting in the inbox means the pane is not closable yet.
      const waiting = await bootChild("repo", { pane: "%43" });
      waiting.fire("session_start");
      queueInboxMessage(waiting.sessionFile, { v: 2, id: "wo-2", kind: "order", text: "Goal: z" });
      waiting.turn("[orchestrator order] Goal: y", "Status: done", "extension");
      assert.match(waiting.progressLines()[0], /^◆43 svc-a · ● REPORTED/);
    } finally {
      tmux.restore();
    }
  });

  it("RX-1: a reported card follows the lead's step mark: waiting names who acts, reading is calm, parked shows the info", async () => {
    const tmux = fakeTmux();
    const step = join(tmux.dir, "step");
    tmux.write(() => `case "$*" in *@pi-child-step*) cat '${step}' ;; esac`);
    writeFileSync(step, "waiting\n");
    try {
      const child = await bootChild("repo", { pane: "%47" });
      child.fire("session_start");
      child.turn("[orchestrator order] Goal: Ship it", "Status: partial", "extension");
      // The pulse re-renders through the TUI the card was last rendered with.
      let renders = 0;
      const tui = { terminal: { rows: 40 }, requestRender() { renders++; } };
      const line = () => child.progressLines(120, tui)[3];
      await until(() => line() === "↪ Waiting for the lead's next step · type here to continue yourself, or /flock → Back to lead", "the waiting step");
      await until(() => renders > 0, "the waiting card pulses");
      writeFileSync(step, "reading\n");
      await new Promise((resolve) => setTimeout(resolve, 2100));
      child.fire("session_tree");
      await until(() => line() === "↪ The lead is reading this report", "the reading step");
      renders = 0;
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert.equal(renders, 0, "calm while the lead reads");
      writeFileSync(step, "parked\tCorrect call: don't run it\n");
      await new Promise((resolve) => setTimeout(resolve, 2100));
      child.fire("session_tree");
      await until(() => line() === "↪ Parked by the lead · Correct call: don't run it", "the parked step");
      child.fire("session_shutdown");
    } finally {
      tmux.restore();
    }
  });

  it("spins the pane border one tmux call at a time and clears it after work (mock timers)", async () => {
    mock.timers.enable({ apis: ["setInterval"] });
    try {
      // Each fake tmux call stays in flight until the test finishes it.
      const calls: Array<{ args: string[]; done: () => void }> = [];
      const inFlight = () => calls.filter((call) => !(call as any).finished);
      const finish = () => {
        const call = inFlight()[0];
        (call as any).finished = true;
        call.done();
      };
      const spinner = createBorderSpinner(250, (args, done) => calls.push({ args, done }));
      mock.timers.tick(1000);
      assert.equal(calls.length, 0, "idle: no spinner");

      spinner.start("%42");
      mock.timers.tick(250);
      assert.deepEqual(calls.map((call) => call.args.join(" ")), ["set-option -p -t %42 @pi-child-spin ⠋"]);
      // A frame is skipped while the previous call runs.
      mock.timers.tick(500);
      assert.equal(calls.length, 1);
      finish();
      mock.timers.tick(250);
      assert.equal(calls.at(-1)!.args.at(-1), "⠙");

      // Stopped mid-call: the clear waits until the call finishes, then unsets the option once.
      spinner.stop();
      assert.equal(calls.length, 2);
      finish();
      assert.deepEqual(calls.at(-1)!.args, ["set-option", "-p", "-u", "-t", "%42", "@pi-child-spin"]);
      finish();
      mock.timers.tick(1000);
      assert.equal(calls.length, 3, "stopped");
      assert.equal(inFlight().length, 0);
    } finally {
      mock.timers.reset();
    }
  });

  it("spins the pane border only while working, honouring reduced motion", async () => {
    const tmux = fakeTmux();
    const log = tmux.log;
    const prevMotion = process.env.PI_FLOCK_REDUCED_MOTION;
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const spins = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter((line) => line.includes("@pi-child-spin")) : []);
    // Waits for a condition instead of a fixed time, so a loaded machine only makes it slower.
    const waitFor = async (check: () => boolean, what: string) => {
      for (const started = Date.now(); !check(); await sleep(50)) if (Date.now() - started > 10_000) assert.fail(`timed out: ${what}\n${spins().join("\n")}`);
    };
    try {
      const child = await bootChild("repo", { pane: "%42" });
      child.fire("session_start");
      await sleep(300);
      assert.deepEqual(spins(), [], "idle: no spinner");

      child.fire("agent_start");
      await waitFor(() => spins().length >= 2, "spinner frames");
      assert.match(spins()[0], /^set-option -p -t %42 @pi-child-spin ⠋$/);
      assert.match(spins()[1], /@pi-child-spin ⠙$/);

      child.fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Status: done" }] }] });
      child.fire("agent_settled", { aborted: false });
      await waitFor(() => /-u -t %42 @pi-child-spin$/.test(spins().at(-1) ?? ""), "cleared after work");

      writeFileSync(log, "");
      process.env.PI_FLOCK_REDUCED_MOTION = "1";
      const calm = await bootChild("repo", { pane: "%43" });
      calm.fire("agent_start");
      await sleep(700);
      calm.fire("session_shutdown");
      assert.deepEqual(spins(), [], "reduced motion: no spinner");
    } finally {
      tmux.restore();
      restoreEnvVar("PI_FLOCK_REDUCED_MOTION", prevMotion);
    }
  });

  it("spins the card only while working and clears the timer on shutdown", async () => {
    mock.timers.enable({ apis: ["setInterval"] });
    try {
      const child = await bootChild("repo");
      let renders = 0;
      const tui = { terminal: { rows: 14 }, requestRender: () => renders++ };
      child.fire("session_start");
      mock.timers.tick(1000);
      assert.equal(renders, 0);

      child.fire("agent_start");
      const first = child.progressLines(100, tui)[0];
      mock.timers.tick(360);
      assert.equal(renders, 3);
      assert.notEqual(child.progressLines(100, tui)[0], first);

      // READY TO CLOSE is the resting state: no spinner, no pulse.
      child.fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Status: done" }] }] });
      child.fire("agent_settled", { aborted: false });
      mock.timers.tick(5000);
      assert.equal(renders, 3);

      child.fire("agent_start");
      child.progressLines(100, tui);
      child.fire("session_shutdown");
      mock.timers.tick(1000);
      assert.equal(renders, 3);

      // Headless sessions never start the spinner.
      const headless = await bootChild("repo");
      headless.ctx.hasUI = false;
      headless.fire("session_start");
      headless.fire("agent_start");
      mock.timers.tick(1000);
      assert.equal(renders, 3);
      assert.equal(headless.widgets.has("workflow-progress"), false);
    } finally {
      mock.timers.reset();
    }
  });
});

it("extracts the scoped child goal from plain and markdown work orders", async () => {
  assert.equal(workOrderGoal("Intent: provider\n\nGoal: Verify the contract\nContext: scratch"), "Verify the contract");
  assert.equal(workOrderGoal("**Goal:** Check the API\nScope: read only"), "Check the API");
  assert.equal(workOrderGoal("No work order header"), "");
});

it("pulses attention states only while the pane is unfocused and puts the tools hint on the footer", async () => {
  const { registerProgress, PULSE_INTERVAL_MS } = await import("../pi-extension/subagents/progress.ts");
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const { api, fire } = createMockExtensionApi();
    const theme = { fg: (c: string, text: string) => (c === "dim" ? `{${text}}` : text), bg: (_: string, text: string) => text, bold: (text: string) => text, inverse: (text: string) => `[${text}]` };
    let renders = 0;
    const tui = { terminal: { rows: 40 }, requestRender: () => renders++ };
    let widget: any;
    let focused = false;
    let state: any = { title: "WAITING FOR ANSWER", phase: "question", summary: "svc-a" };
    registerProgress(api, () => state, { hint: "Ctrl+Alt+O tools", focused: () => focused });
    const ctx = { hasUI: true, sessionManager: { getBranch: () => [] }, ui: { setWidget: (_k: string, f: Function) => { widget = f(tui, theme); } } };
    fire("session_start", {}, ctx);
    const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
    const head = () => strip(widget.render(100)[0]);
    assert.match(head(), /^╭ svc-a · \[\? WAITING/);
    mock.timers.tick(PULSE_INTERVAL_MS);
    assert.match(head(), /^╭ svc-a · \? WAITING/);
    mock.timers.tick(PULSE_INTERVAL_MS);
    assert.match(head(), /^╭ svc-a · \[\? WAITING/);
    assert.equal(renders, 2);

    // Focused: steady inverse, no further renders.
    mock.timers.tick(PULSE_INTERVAL_MS);
    focused = true;
    mock.timers.tick(PULSE_INTERVAL_MS * 4);
    assert.equal(renders, 4);
    assert.match(head(), /^╭ svc-a · \[\? WAITING/);

    // Without a next step or goal the hint takes the footer's left side, on the full and the compact card.
    const full = widget.render(100).map(strip);
    assert.match(full.at(-1), /^╰ \{Ctrl\+Alt\+O tools\} ─+╯$/);
    assert.equal(visibleWidth(full.at(-1)), 100);
    assert.match(strip(widget.render(69)[1]), /^╰ \{Ctrl\+Alt\+O tools\} ─+╯$/);
    tui.terminal.rows = 12;
    assert.deepEqual(widget.render(100).map(strip).map((line: string) => line[0]), ["╭", "╰"]);

    // Calm states and shutdown stop the pulse.
    focused = false;
    state = { title: "READY TO CLOSE", phase: "done", summary: "svc-a" };
    fire("session_start", {}, ctx);
    mock.timers.tick(PULSE_INTERVAL_MS * 4);
    assert.equal(renders, 4);
    state = { ...state, phase: "reported" };
    fire("session_start", {}, ctx);
    fire("session_shutdown", {}, ctx);
    mock.timers.tick(PULSE_INTERVAL_MS * 4);
    assert.equal(renders, 4);
  } finally {
    mock.timers.reset();
  }
});

it("reduced motion: the card neither spins nor pulses and starts no timer", async () => {
  const { registerProgress } = await import("../pi-extension/subagents/progress.ts");
  const saved = process.env.PI_FLOCK_REDUCED_MOTION;
  process.env.PI_FLOCK_REDUCED_MOTION = "1";
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const { api, fire } = createMockExtensionApi();
    const theme = { fg: (_c: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text, inverse: (text: string) => `[${text}]` };
    let renders = 0;
    let widget: any;
    let state: any = { title: "WORKING", phase: "working", spinning: true };
    registerProgress(api, () => state);
    const ctx = { hasUI: true, sessionManager: { getBranch: () => [] }, ui: { setWidget: (_k: string, f: Function) => { widget = f({ requestRender: () => renders++ }, theme); } } };
    fire("session_start", {}, ctx);
    const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
    assert.match(strip(widget.render(80)[0]), /^╭ ◉ WORKING ─+╮$/);
    state = { title: "WAITING FOR ANSWER", phase: "question" };
    fire("session_start", {}, ctx);
    const first = widget.render(80)[0];
    mock.timers.tick(5000);
    assert.equal(renders, 0);
    assert.equal(widget.render(80)[0], first);
  } finally {
    mock.timers.reset();
    restoreEnvVar("PI_FLOCK_REDUCED_MOTION", saved);
  }
});

it("keeps the progress card compact and scrolls to the end of a saved recap", async () => {
  const { registerProgress, showProgress } = await import("../pi-extension/subagents/progress.ts");
  const { api, fire } = createMockExtensionApi();
  const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text };
  const tui = { terminal: { rows: 14 }, requestRender() {} };
  let card: string[] = [];
  const recap = "A long saved recap with decisions and evidence. ".repeat(12) + "FINAL MARKER";
  const state = () => ({ title: "IDLE", phase: "ready", objective: "Ship changes" }) as const;
  registerProgress(api, state);
  const ctx = { hasUI: true, sessionManager: { getBranch: () => [{ type: "custom", customType: "ac-recap", timestamp: new Date().toISOString(), data: { text: recap } }] }, ui: {
    // A pane roomy enough for the full card; the progress view below pages at 14 rows.
    setWidget: (_key: string, factory: Function) => { card = factory({ ...tui, terminal: { rows: 40 } }, theme).render(70); },
    custom: (factory: Function) => new Promise((done) => {
      const view = factory(tui, theme, {}, done);
      assert.doesNotMatch(view.render(42).join(" "), /FINAL MARKER/);
      view.handleInput("\x1b[F");
      assert.match(view.render(42).join(" "), /FINAL MARKER/);
      view.handleInput("\x1b");
    }),
  } };
  fire("session_start", {}, ctx);
  assert.equal(card.length, 4);
  assert.ok(card.every((line) => visibleWidth(line) === 70));
  assert.doesNotMatch(card.join(" "), /FINAL MARKER/);
  await showProgress(ctx as any, state());
});
