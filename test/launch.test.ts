// launch.ts and watch.ts: interruption, exit reporting, multi-repo spawns, clone on demand.
import {
  createTestDir,
  withTempDir,
  restoreEnvVar,
  withMockedNow,
  createMockExtensionApi,
  fakeTmux,
  queuedInbox,
  setEnv,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { describe, it, after, beforeEach, afterEach, mock, before } from "node:test";
import { writeFileSync, readFileSync, readdirSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import {
  getSessionId,
  readNameRegistry,
  readSubagentLoadout,
  registerName,
  writeSubagentLoadout,
} from "../pi-extension/subagents/session.ts";
import { shellEscape } from "../pi-extension/subagents/tmux.ts";
import { classifyStatus, createStatusState, observeStatus } from "../pi-extension/subagents/status.ts";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { runningSubagents, CLOSE_ON_SHUTDOWN, live } from "../pi-extension/subagents/state.ts";
import { canonicalDir, discoverAgentDefinitions } from "../pi-extension/subagents/agents.ts";
import { handleOccupiedSpawn, handleSubagentSteer, resolveRunningByName, steerSubagent, userClosedNote, closeNote } from "../pi-extension/subagents/orders.ts";
import { occupiedReopenError, uniqueRunningName, reservedNames, closeOrphanOnThrow, getShellReadyDelayMs, resolveResumeLaunchBehavior, slug, stamp, goalEnvParts, buildChildCommand } from "../pi-extension/subagents/launch.ts";
import { resolveResultPresentation, completionMessage, shouldCloseAfterWatchError } from "../pi-extension/subagents/watch.ts";
import { drainInbox, openInbox, queueInboxMessage } from "../pi-extension/subagents/child-inbox.ts";
import { setTranscriptMode } from "../pi-extension/subagents/transcript.ts";
import { statusConfig as transcriptConfig } from "../pi-extension/subagents/state.ts";

// These tests check the full boxes: transcript full, also in each session they start. The compact lines: transcript.test.ts.
before(() => {
  transcriptConfig.flockDefaults.transcript = "full";
  setTranscriptMode("full");
});

describe("subagent interruption", () => {
  function makeRunning(overrides: Record<string, unknown> = {}) {
    return {
      id: "a1",
      name: "Worker",
      task: "",
      surface: "pane-1",
      startTime: 0,
      sessionFile: "worker.jsonl",
      interactive: false,
      statusState: createStatusState({ startTimeMs: 0 }),
      ...overrides,
    };
  }

  describe("occupied cwd never redirects to another child (P-5)", () => {
    const runningMap = runningSubagents as Map<string, any>;
    let dir = "";
    let inbox = "";
    beforeEach(() => {
      runningMap.clear();
      dir = canonicalDir(createTestDir("pi-occupied-"));
      const sessionFile = join(dir, "y.jsonl");
      inbox = `${sessionFile}.inbox`;
      runningMap.set("y1", makeRunning({ id: "y1", name: "svc-y", persistent: true, cwd: dir, sessionFile }));
    });
    after(() => runningMap.clear());
    const inboxLines = () => queuedInbox(inbox.replace(/\.inbox$/, "")).map((message) => JSON.stringify(message));

    for (const name of ["svc-y", undefined]) {
      it(`reuses the running child when name is ${name ?? "omitted"}`, () => {
        const result = handleOccupiedSpawn({ name, task: "do x" }, runningMap.get("y1"), dir);
        assert.ok(result.content[0].text.startsWith(`Reused running child "svc-y" in ${dir}; no new pane.`));
        assert.equal(result.details.status, "steered");
        assert.equal(result.details.reused, true);
        assert.deepEqual(inboxLines(), [JSON.stringify({ v: 2, id: "wo-1", kind: "order", text: "do x" })]);
      });
    }

    it("refuses a spawn with a different name and delivers nothing", () => {
      const result = handleOccupiedSpawn({ name: "svc-x", task: "do x" }, runningMap.get("y1"), dir);
      assert.equal(
        result.content[0].text,
        `Directory ${dir} already has running child "svc-y". Send the order to it with subagent_message({ name: "svc-y" }), or spawn with a distinct intent (new worktree) or worktree: true.`,
      );
      assert.deepEqual(result.details, { error: "occupied", existing: "svc-y" });
      assert.deepEqual(inboxLines(), []);
    });

    it("refuses to reopen a closed child into a cwd held by another and delivers nothing", () => {
      const result = occupiedReopenError("svc-x", dir);
      assert.equal(result.content[0].text, `Cannot reopen "svc-x": ${dir} is in use by running child "svc-y". Message "svc-y" instead, or close it first.`);
      assert.deepEqual(result.details, { error: "occupied", existing: "svc-y" });
      assert.equal(occupiedReopenError("svc-x", join(dir, "elsewhere")), undefined);
      assert.deepEqual(inboxLines(), []);
    });

    it("still steers a running child by exact name", () => {
      const result = handleSubagentSteer({ name: "svc-y", message: "go" });
      assert.deepEqual(result.details, { id: "y1", name: "svc-y", status: "steered", messageId: "wo-1", kind: "order", seq: 0 });
      assert.deepEqual(inboxLines(), [JSON.stringify({ v: 2, id: "wo-1", kind: "order", text: "go" })]);
    });
  });

  it("registers subagent_message and not the old interrupt/resume tools", () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const names = registeredTools.map((tool) => tool.name);
    assert.equal(names.includes("subagent_message"), true);
    assert.equal(names.includes("subagent_interrupt"), false);
    assert.equal(names.includes("subagent_resume"), false);
  });

  it("resolves a running subagent by exact name and reports ambiguity", () => {
    const runningMap = runningSubagents as Map<string, any>;
    runningMap.clear();

    try {
      runningMap.set("a1", makeRunning({ id: "a1", name: "Worker", surface: "a1", sessionFile: "a1.jsonl" }));
      runningMap.set("b2", makeRunning({ id: "b2", name: "Worker", surface: "b2", sessionFile: "b2.jsonl" }));
      runningMap.set("c3", makeRunning({ id: "c3", name: "Scout", surface: "c3", sessionFile: "c3.jsonl" }));

      const byName = resolveRunningByName("Scout");
      assert.equal(byName.running.id, "c3");

      const ambiguous = resolveRunningByName("Worker");
      assert.match(ambiguous.error, /Ambiguous subagent name/);

      const missing = resolveRunningByName("Ghost");
      assert.match(missing.error, /No running subagent named "Ghost"/);
    } finally {
      runningMap.clear();
    }
  });

  it("uniqueRunningName suffixes defaulted names that collide with running subagents", () => {
    const runningMap = runningSubagents as Map<string, any>;
    runningMap.clear();

    try {
      // No collision: base name is returned untouched.
      assert.equal(uniqueRunningName("worker"), "worker");

      runningMap.set("a1", makeRunning({ id: "a1", name: "worker", surface: "a1" }));
      assert.equal(uniqueRunningName("worker"), "worker-2");

      runningMap.set("b2", makeRunning({ id: "b2", name: "worker-2", surface: "b2" }));
      assert.equal(uniqueRunningName("worker"), "worker-3");

      // A distinct base is unaffected by the worker collisions.
      assert.equal(uniqueRunningName("scout"), "scout");
    } finally {
      runningMap.clear();
    }
  });

  it("uniqueRunningName also avoids names already taken in the persistent registry", () => {
    const runningMap = runningSubagents as Map<string, any>;
    const reserved = reservedNames as Set<string>;
    runningMap.clear();
    reserved.clear();

    try {
      // A finished subagent's name lives in the registry even though nothing is
      // running — a fresh default must skip it so names stay unique session-wide.
      const registryNames = new Set(["worker", "worker-2"]);
      assert.equal(uniqueRunningName("worker", registryNames), "worker-3");
      // A name not in the registry (or running/reserved) is unaffected.
      assert.equal(uniqueRunningName("scout", registryNames), "scout");
      // An empty registry behaves like before.
      assert.equal(uniqueRunningName("worker", new Set()), "worker");
    } finally {
      runningMap.clear();
      reserved.clear();
    }
  });

  it("uniqueRunningName also avoids names reserved by in-flight parallel spawns", () => {
    const runningMap = runningSubagents as Map<string, any>;
    const reserved = reservedNames as Set<string>;
    runningMap.clear();
    reserved.clear();

    try {
      // Simulate the first parallel spawn reserving its default name before it
      // has registered in runningSubagents.
      reserved.add(uniqueRunningName("scout")); // "scout"
      // The second spawn, running concurrently, must not reuse it.
      assert.equal(uniqueRunningName("scout"), "scout-2");
      reserved.add("scout-2");
      assert.equal(uniqueRunningName("scout"), "scout-3");
    } finally {
      runningMap.clear();
      reserved.clear();
    }
  });

  it("returns an explicit error when steering delivery fails", () => {
    // The inbox dir can't be made under a file.
    const running = makeRunning({ sessionFile: "/dev/null/worker.jsonl" });

    const result = steerSubagent(running, "hi");

    assert.match(result.error, /Failed to deliver message/);
  });

  it("delivers a steer message and forces local status waiting", () => {
    const runningMap = runningSubagents as Map<string, any>;
    const dir = createTestDir();
    const sessionFile = join(dir, "worker.jsonl");
    runningMap.clear();

    const activeState = observeStatus(
      createStatusState({ startTimeMs: 0 }),
      {
        snapshot: "present",
        updatedAt: 5_000,
        sequence: 1,
        phase: "active",
        active: true,
        activeScope: "tool",
        activeSince: 5_000,
        activityLabel: "bash",
      },
      5_000,
    );

    try {
      runningMap.set("a1", makeRunning({ statusState: activeState, sessionFile }));

      const result = withMockedNow(20_000, () => handleSubagentSteer({ name: "Worker", message: "keep going" }));

      assert.deepEqual(queuedInbox(sessionFile).map((message) => message.text), ["keep going"]);
      assert.match(result.content[0].text, /^Order wo-1 queued for "Worker"\./);
      assert.deepEqual(result.details, { id: "a1", name: "Worker", status: "steered", messageId: "wo-1", kind: "order", seq: 0 });
      const snapshot = classifyStatus(runningMap.get("a1").statusState, 20_000);
      assert.equal(snapshot.kind, "waiting");
      assert.equal(runningMap.has("a1"), true);
    } finally {
      runningMap.clear();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires a message when steering", () => {
    const runningMap = runningSubagents as Map<string, any>;
    runningMap.clear();
    try {
      runningMap.set("a1", makeRunning());
      const result = handleSubagentSteer({ name: "Worker", message: "  " });
      assert.match(result.content[0].text, /`message` is required/);
    } finally {
      runningMap.clear();
    }
  });

  it("leaves status unchanged when steering delivery fails in the tool path", () => {
    const runningMap = runningSubagents as Map<string, any>;
    runningMap.clear();

    const activeState = observeStatus(
      createStatusState({ startTimeMs: 0 }),
      {
        snapshot: "present",
        updatedAt: 5_000,
        sequence: 1,
        phase: "active",
        active: true,
        activeScope: "tool",
        activeSince: 5_000,
        activityLabel: "bash",
      },
      5_000,
    );

    try {
      runningMap.set("a1", makeRunning({ statusState: activeState, sessionFile: "/dev/null/worker.jsonl" }));

      const result = withMockedNow(20_000, () => handleSubagentSteer({ name: "Worker", message: "go" }));

      assert.match(result.content[0].text, /Failed to deliver message/);
      assert.equal(classifyStatus(runningMap.get("a1").statusState, 20_000).kind, "active");
    } finally {
      runningMap.clear();
    }
  });

  it("formats exit code 130 as an ordinary failure", () => {
    const presentation = resolveResultPresentation(
      {
        exitCode: 130,
        elapsed: 61,
        summary: "Sub-agent exited with code 130",
        sessionFile: "/tmp/subagent.jsonl",
        sessionId: "019f-abc",
      },
      "Worker",
    );

    assert.match(presentation, /failed \(exit code 130\)/);
    assert.doesNotMatch(presentation, /interrupted/);
    // Follow-ups reference the name (not the session id).
    assert.match(presentation, /subagent_message\(\{ name: "Worker"/);
    assert.doesNotMatch(presentation, /Session id:/);
  });

  it("renders a clear provider/agent error when errorMessage is set", () => {
    // Previously, an overload retry-exhaustion produced exitCode 0 with a
    // stale summary — the orchestrator thought the subagent finished
    // quickly. With the error sidecar plumbed through, the presentation
    // must call out the failure, include the underlying error, and tell the
    // orchestrator how to recover.
    const presentation = resolveResultPresentation(
      {
        exitCode: 1,
        elapsed: 14,
        summary: "ignored when errorMessage is present",
        sessionFile: "/tmp/subagent.jsonl",
        sessionId: "019f-xyz",
        errorMessage: "Anthropic 529 Overloaded after 3 retries",
      },
      "Worker",
    );

    assert.match(presentation, /Sub-agent "Worker" failed/);
    assert.match(presentation, /provider\/agent error — auto-retry exhausted/);
    assert.match(presentation, /Error: Anthropic 529 Overloaded after 3 retries/);
    assert.match(presentation, /subagent_message\(\{ name: "Worker"/);
    assert.doesNotMatch(presentation, /Session id:/);
    assert.doesNotMatch(presentation, /ignored when errorMessage is present/);
  });
});

describe("child exit reporting", () => {
  const theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t };
  const result = { name: "repo", task: "", summary: "Last report again", exitCode: 0, elapsed: 90, sessionFile: "/tmp/repo.jsonl", sessionId: "s1" };

  it("posts a display-only closed note when the user closes a persistent child", () => {
    for (const exit of [result, { ...result, exitCode: 1, errorMessage: "tmux pane closed" }]) {
      const note = userClosedNote({ name: "repo", persistent: true }, exit);
      assert.equal(note.options.triggerTurn, false);
      assert.equal(note.message.customType, "subagent_result");
      assert.equal(note.message.content, 'Sub-agent "repo" closed by the user');
      assert.equal(note.message.details.closed, true);
      assert.doesNotMatch(JSON.stringify(note), /Last report again/);
    }
  });

  it("keeps waking the orchestrator for auto-exit children and persistent failures", () => {
    assert.equal(userClosedNote({ name: "w", persistent: false }, result), undefined);
    assert.equal(userClosedNote({ name: "repo", persistent: true }, { ...result, exitCode: 1, errorMessage: "529 Overloaded" }), undefined);
    assert.equal(userClosedNote({ name: "repo", persistent: true }, { ...result, exitCode: 1, error: "boom" }), undefined);
  });

  describe("one completion handler for spawn, reopen and reconnect", () => {
    const source = ["index.ts", "watch.ts", "launch.ts"].map((file) => readFileSync(new URL(`../pi-extension/subagents/${file}`, import.meta.url), "utf8")).join("\n");

    it("routes all three watchers through reportWhenDone", () => {
      assert.equal(source.match(/\breportWhenDone\(running[,)]/g)?.length, 3);
      assert.equal(source.match(/\bwatchSubagent\(running[,)]/g)?.length, 1);
    });

    it("sends the same full result card with details for every path", () => {
      withTempDir((dir) => {
        const sessionFile = join(dir, "w.jsonl");
        const exit = { ...result, name: "w", sessionFile, exitCode: 1, errorMessage: "529 Overloaded", stats: { turns: 2 } };
        const children = {
          spawn: { name: "w", agent: "worker", task: "do it", sessionFile },
          reopen: { name: "w", agent: "worker", task: "again", sessionFile },
          reconnect: { name: "w", agent: "worker", task: "", sessionFile, persistent: true },
        };
        for (const [path, child] of Object.entries(children)) {
          const final = completionMessage(child, exit);
          assert.equal(final.message.customType, "subagent_result", path);
          assert.deepEqual(final.options, { triggerTurn: true, deliverAs: "steer" }, path);
          assert.match(final.message.content, /Sub-agent "w" failed/, path);
          assert.deepEqual(final.message.details, {
            name: "w", task: child.task, agent: "worker", exitCode: 1, elapsed: 90, sessionFile,
            sessionId: "s1", errorMessage: "529 Overloaded", stats: { turns: 2 },
          }, path);
        }
      });
    });

    it("keeps the quiet close note for a persistent child the user closed", () => {
      withTempDir((dir) => {
        const child = { name: "repo", agent: "repo", task: "", sessionFile: join(dir, "repo.jsonl"), persistent: true };
        const final = completionMessage(child, result);
        assert.equal(final.message.content, 'Sub-agent "repo" closed by the user');
        assert.equal(final.options.triggerTurn, false);
      });
    });
  });

  it("reports undrained inbox messages once on close, reads every readable file and names each unreadable one", async () => {
    const dir = createTestDir("pi-undelivered-");
    const sessionFile = join(dir, "repo.jsonl");
    const inbox = `${sessionFile}.inbox.d`;
    const steer = (text: string) => steerSubagent({ name: "repo", surface: "%none", sessionFile } as any, text);
    steer("second");
    steer("x".repeat(600));
    // A taken file (the child stopped mid-handoff), a rejected one and an unreadable entry.
    writeFileSync(join(inbox, "0-a.json.taken"), JSON.stringify({ v: 2, id: "wo-4", kind: "order", text: "taken" }));
    writeFileSync(join(inbox, "0-b.json.rejected"), "{not json");
    mkdirSync(join(inbox, "0-bad.json"));
    // A pre-upgrade archive: listed once as not run, kept on disk.
    mkdirSync(join(inbox, "legacy-123"));
    writeFileSync(join(inbox, "legacy-123", "repo.jsonl.inbox"), `${JSON.stringify({ v: 2, id: "wo-9", kind: "order", text: "old" })}\n`);
    const quiet = userClosedNote({ name: "repo", persistent: true }, result);
    const note = closeNote({ name: "repo", agent: "repo", sessionFile, persistent: true }, quiet, 42);
    assert.equal(note.message.customType, "subagent_undelivered");
    assert.deepEqual(note.options, { triggerTurn: true, deliverAs: "steer" });
    assert.match(note.message.content, /^Sub-agent "repo" closed by the user with open work\.\n\n3 undelivered message\(s\):\n\n1\. \{not json\n\n2\. second\n\n3\. x{500}…\n/);
    assert.doesNotMatch(note.message.content, /x{501}/);
    assert.match(note.message.content, /1 message\(s\) taken but not finished when it stopped; they may have been delivered already:\n\n1\. \[orchestrator order wo-4\] taken\n/);
    assert.match(note.message.content, /Part of its inbox could not be read: \S*0-bad\.json: EISDIR\./);
    assert.match(note.message.content, /Pre-upgrade messages, not run \(archived\):\n- \S*legacy-123\.listed: 1 message\(s\) \(wo-9\)\n/);
    assert.match(note.message.content, /subagent_message/);
    assert.deepEqual(readdirSync(dir), ["repo.jsonl.inbox.d", "repo.jsonl.inbox.undelivered-42", "repo.jsonl.reports"]);
    // A2-6: saved before the inbox moved, to be sent until the lead has it.
    const saved = JSON.parse(readFileSync(note.envelope, "utf8"));
    assert.deepEqual(saved, { v: 2, state: "closed", customType: "subagent_undelivered", triggerTurn: true, report: note.message.content, details: note.message.details, cleanup: saved.cleanup });
    assert.deepEqual([saved.cleanup.undelivered, saved.cleanup.lines.length, saved.cleanup.files.length, saved.cleanup.archives], [join(dir, "repo.jsonl.inbox.undelivered-42"), 4, 4, [join(inbox, "legacy-123")]]);
    assert.deepEqual(readdirSync(inbox), ["0-bad.json", "legacy-123.listed"]);
    assert.equal(readFileSync(join(dir, "repo.jsonl.inbox.undelivered-42"), "utf8").split("\n").filter(Boolean).length, 4);

    const { api, registeredMessageRenderers } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const { renderer } = registeredMessageRenderers.find((entry) => entry.name === "subagent_undelivered");
    (await import("@earendil-works/pi-coding-agent")).initTheme();
    const collapsed = renderer(note.message, { expanded: false }, theme).render(100).join("\n");
    assert.match(collapsed, /closed with 3 undelivered message\(s\), 1 maybe delivered, pre-upgrade not run/);
    assert.match(collapsed, /\{not json/);

    // Moved away: once the unreadable entry is gone, a second watcher end reports only the quiet note.
    rmSync(join(inbox, "0-bad.json"), { recursive: true });
    assert.equal(closeNote({ name: "repo", sessionFile, persistent: true }, quiet), quiet);
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps the quiet closed note when the inbox is empty", () => {
    const dir = createTestDir("pi-undelivered-");
    const sessionFile = join(dir, "repo.jsonl");
    writeFileSync(`${sessionFile}.inbox`, "\n");
    const quiet = userClosedNote({ name: "repo", persistent: true }, result);
    assert.equal(closeNote({ name: "repo", sessionFile, persistent: true }, quiet), quiet);
    assert.ok(existsSync(`${sessionFile}.inbox`));
    assert.equal(userClosedNote({ name: "repo", persistent: true }, result).options.triggerTurn, false);
    rmSync(dir, { recursive: true, force: true });
  });

  it("renders a closed note without a summary", () => {
    const { api, registeredMessageRenderers } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const { renderer } = registeredMessageRenderers.find((entry) => entry.name === "subagent_result");
    const note = userClosedNote({ name: "repo", persistent: true }, result);
    const text = renderer(note.message, { expanded: true }, theme).render(100).join("\n");
    assert.match(text, /closed by the user/);
    assert.doesNotMatch(text, /✗|failed/);
  });

  it("sizes the result's context gauge from the lead's model registry, else the family guess (17)", () => {
    const { api, registeredMessageRenderers } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const { renderer } = registeredMessageRenderers.find((entry) => entry.name === "subagent_result");
    const stats = { provider: "github-copilot", model: "claude-opus-5.5", toolCount: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: 64_000, cost: 0 };
    const render = (details: object) => renderer({ content: "", details: { name: "repo", exitCode: 0, elapsed: 5, ...details } }, { expanded: true }, theme).render(100).join("\n");
    const savedCtx = live.ctx;
    live.ctx = { modelRegistry: { find: (provider: string, id: string) => provider === "github-copilot" && id === "claude-opus-5.5" ? { contextWindow: 128_000 } : undefined } } as any;
    try {
      assert.match(render({ stats }), /50\.0%\/128k/);
      // No registry entry: the claude guess (200k).
      assert.match(render({ stats: { ...stats, provider: "anthropic" } }), /32\.0%\/200k/);
    } finally {
      live.ctx = savedCtx;
    }
  });

  it("presents a closed pane as a pane close, not a provider error", () => {
    const presentation = resolveResultPresentation({ ...result, exitCode: 1, errorMessage: "tmux pane closed" }, "Worker");
    assert.match(presentation, /Sub-agent "Worker" failed after 1m 30s \(pane closed before it finished\)/);
    assert.doesNotMatch(presentation, /provider|auto-retry/);

    const { api, registeredMessageRenderers } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const { renderer } = registeredMessageRenderers.find((entry) => entry.name === "subagent_result");
    const text = renderer(
      { content: presentation, details: { name: "Worker", exitCode: 1, elapsed: 90, errorMessage: "tmux pane closed" } },
      { expanded: true },
      theme,
    ).render(100).join("\n");
    assert.match(text, /failed \(pane closed\)/);
    assert.doesNotMatch(text, /provider/);
  });

  it("closes a pane created by a launch that then fails", async () => {
    const closed: string[] = [];
    await assert.rejects(
      closeOrphanOnThrow(async (track: (s: string) => string) => {
        track("%42");
        throw new Error("send failed");
      }, (surface: string) => closed.push(surface)),
      /send failed/,
    );
    assert.deepEqual(closed, ["%42"]);

    assert.equal(await closeOrphanOnThrow(async (track: (s: string) => string) => track("%43"), (s: string) => closed.push(s)), "%43");
    await assert.rejects(closeOrphanOnThrow(async () => { throw new Error("before pane"); }, (s: string) => closed.push(s)));
    assert.deepEqual(closed, ["%42"]);
  });
});

describe("subagent startup delay", () => {
  it("defaults to 500ms when no env var is set", () => {

    const original = process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
    delete process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
    try {
      assert.equal(getShellReadyDelayMs(), 500);
    } finally {
      if (original == null) delete process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
      else process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = original;
    }
  });

  it("uses PI_SUBAGENT_SHELL_READY_DELAY_MS when it is set", () => {

    const original = process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
    process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = "2500";
    try {
      assert.equal(getShellReadyDelayMs(), 2500);
    } finally {
      if (original == null) delete process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
      else process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = original;
    }
  });
});

describe("multi-repo orchestration", () => {
  it("spawning tools are registered inactive until flock mode is on", () => {
    const { api, registeredTools, registeredCommands } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    for (const name of ["subagent", "subagent_message", "subagents_list"]) {
      assert.equal(registeredTools.find((t) => t.name === name)?.defaultActive, false, name);
    }
    assert.ok(registeredCommands.find((c) => c.name === "flock"));
  });

  it("/flock toggles spawning tools and persists the state", async () => {
    const { api, registeredCommands } = createMockExtensionApi();
    let active = ["read", "bash"];
    const entries: any[] = [];
    api.getActiveTools = () => active;
    api.setActiveTools = (names: string[]) => { active = names; };
    api.appendEntry = (customType: string, data: any) => entries.push({ customType, data });
    (subagentsModule as any).default(api);
    const cmd = registeredCommands.find((c) => c.name === "flock");
    const ctx = { ui: { notify() {} }, sessionManager: { getBranch: () => [] } };

    await cmd.handler("on", ctx);
    assert.deepEqual([...active].sort(), ["bash", "read", "subagent", "subagent_message", "subagent_review", "subagents_list"], "RB-2: subagent_review with the gate on (ask)");
    await cmd.handler("off", ctx);
    assert.deepEqual(active, ["read", "bash"]);
    // FS-1: one flock-settings entry per change, with every setting.
    assert.deepEqual(entries.map((e) => [e.customType, e.data.delegate]), [["flock-settings", true], ["flock-settings", false]]);
  });

  it("Ctrl+Alt+D/S/C toggle delegate, autospawn and autoclose through the dashboard's host path", async () => {
    const { api, registeredShortcuts } = createMockExtensionApi();
    let active = ["read"];
    api.getActiveTools = () => active;
    api.setActiveTools = (names: string[]) => { active = names; };
    api.appendEntry = () => {};
    (subagentsModule as any).default(api);
    const notes: string[] = [];
    const confirms: boolean[] = [];
    const ctx = { hasUI: true, sessionManager: { getBranch: () => [] }, ui: {
      notify: (text: string) => notes.push(text),
      confirm: async (title: string) => { notes.push(`confirm:${title}`); return confirms.shift(); },
    } };
    const press = (key: string) => registeredShortcuts.get(key).handler(ctx);

    await press("ctrl+alt+s");
    await press("ctrl+alt+d");
    assert.ok(active.includes("subagent"));
    await press("ctrl+alt+s");
    await press("ctrl+alt+c");
    await press("ctrl+alt+c");
    // Delegate off with autospawn on asks first, as dashboard `o` does.
    confirms.push(false, true);
    await press("ctrl+alt+d");
    await press("ctrl+alt+d");
    assert.deepEqual(active, ["read"]);
    assert.deepEqual(notes, [
      "Autospawn requires flock mode in the parent pane.",
      "Flock mode on",
      "Autospawn on: new children and worktrees can launch without asking.",
      "Autoclose on: a child closes once it reports done.",
      "Autoclose off: finished children stay open until you close them.",
      "confirm:Turn flock mode off?",
      "confirm:Turn flock mode off?",
      "Flock mode off",
    ]);
  });

  it("delivers steers to pi children through the session inbox, not the pane", async () => {
    const dir = createTestDir("pi-inbox-");
    const running = {
      id: "p1", name: "svc-a", task: "", surface: "pane-9", startTime: 0,
      sessionFile: join(dir, "a.jsonl"), interactive: true, persistent: true,
      statusState: createStatusState({ startTimeMs: 0 }),
    };
    openInbox(running.sessionFile);
    assert.deepEqual(steerSubagent(running, "Goal: x\nScope: y"), { ok: true });
    assert.deepEqual(steerSubagent(running, "second"), { ok: true });
    // One file per message in the inbox dir; no appended file.
    assert.equal(readdirSync(`${running.sessionFile}.inbox.d`).length, 2);
    assert.ok(!existsSync(`${running.sessionFile}.inbox`));
    // Newlines survive (no pane typing); both queued messages come out in order.
    const sent: string[][] = [];
    const texts = (messages: any[]) => messages.map((message) => message.text);
    assert.deepEqual(texts(drainInbox(running.sessionFile, (messages) => { sent.push(texts(messages)); })), ["Goal: x\nScope: y", "second"]);
    assert.deepEqual(drainInbox(running.sessionFile, (messages) => { sent.push(texts(messages)); }), []);
    assert.deepEqual(sent, [["Goal: x\nScope: y", "second"]]);
    assert.deepEqual(readdirSync(`${running.sessionFile}.inbox.d`), []);
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps inbox messages in order when the send throws, and delivers them next tick", async () => {
    const dir = createTestDir("pi-inbox-");
    const sessionFile = join(dir, "a.jsonl");
    openInbox(sessionFile);
    queueInboxMessage(sessionFile, { v: 2, kind: "order", text: "one" });
    queueInboxMessage(sessionFile, { v: 2, kind: "order", text: "two" });
    assert.deepEqual(drainInbox(sessionFile, () => {
      // The parent sends while the send is in flight; it must stay behind the kept messages.
      queueInboxMessage(sessionFile, { v: 2, kind: "order", text: "three" });
      throw new Error("send failed");
    }), []);
    const sent: string[][] = [];
    const texts = (messages: any[]) => messages.map((message) => message.text);
    assert.deepEqual(texts(drainInbox(sessionFile, (messages) => { sent.push(texts(messages)); })), ["one", "two", "three"]);
    assert.deepEqual(sent, [["one", "two", "three"]]);
    assert.deepEqual(readdirSync(dir), ["a.jsonl.inbox.d"]);
    assert.deepEqual(readdirSync(`${sessionFile}.inbox.d`), []);
    rmSync(dir, { recursive: true, force: true });
  });

  it("orchestrator mode is on by default at top level, shows the flock panel (no footer, card or old widget) and honours a persisted off", () => {
    const boot = (entries: any[], subagentSession?: string) => {
      const { api, fire } = createMockExtensionApi();
      let active = ["read"];
      const status: Record<string, string | undefined> = {};
      const widgets = new Map<string, any>();
      api.getActiveTools = () => active;
      api.setActiveTools = (names: string[]) => { active = names; };
      (subagentsModule as any).default(api);
      const saved = process.env.PI_SUBAGENT_SESSION;
      if (subagentSession) process.env.PI_SUBAGENT_SESSION = subagentSession;
      else delete process.env.PI_SUBAGENT_SESSION;
      try {
        fire("session_start", {}, {
          hasUI: true,
          ui: { setStatus: (key: string, text?: string) => { status[key] = text; }, setWidget: (key: string, w: any) => widgets.set(key, w) },
          sessionManager: { getBranch: () => entries },
        });
      } finally {
        restoreEnvVar("PI_SUBAGENT_SESSION", saved);
      }
      const panel = () => widgets.get("flock-panel")?.(null, {}).render(100).map((l: string) => l.replace(/\x1b\[[0-9;]*m/g, ""));
      return { active, status, widgets, panel };
    };

    const fresh = boot([]);
    assert.ok(fresh.active.includes("subagent"));
    assert.deepEqual(fresh.panel(), ["🦆 ● flock · no children · ○ autospawn | ○ autoclose | review ask ×1 · /fl"]);
    assert.deepEqual([...fresh.widgets.keys()], ["flock-panel"], "no workflow-progress card, no subagent-status box");
    assert.equal(fresh.status.orchestrator, undefined, "no footer status");
    assert.equal(fresh.status["auto-approve"], undefined);
    assert.equal(fresh.status["orchestrator-goal"], undefined);

    const off = boot([{ type: "custom", customType: "subagents-orchestrate", data: { on: false } }]);
    assert.equal(off.active.includes("subagent"), false);
    assert.deepEqual(off.panel(), ["🦆 ○ flock · /fl"]);

    const child = boot([], "/tmp/child.jsonl");
    assert.equal(child.active.includes("subagent"), false);
    assert.equal(child.widgets.get("flock-panel"), undefined, "children keep their own card");
    assert.equal(child.status.orchestrator, undefined);
  });

  it("canonicalDir treats a symlinked path and its target as one directory", async () => {
    const { symlinkSync, realpathSync } = await import("node:fs");
    const dir = createTestDir("pi-canon-");
    mkdirSync(join(dir, "real"));
    symlinkSync(join(dir, "real"), join(dir, "link"));
    assert.equal(canonicalDir(join(dir, "link")), realpathSync(join(dir, "real")));
    assert.equal(canonicalDir(join(dir, "real", "..", "real")), realpathSync(join(dir, "real")));
    // Missing dirs fall back to a plain resolve instead of throwing.
    assert.equal(canonicalDir("/nonexistent/x/../y"), "/nonexistent/y");
    rmSync(dir, { recursive: true, force: true });
  });

  it("names artifact and script files exactly as before the slug/stamp helpers", () => {
    // The inline chain slug() replaced; file names must not change.
    const legacy = (name: string) => name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "");
    for (const name of ["Scout", "repo: API v2", "  Fix -- the  bug!  ", "über-child", "---", "", "a_b.c"]) {
      assert.equal(slug(name, "subagent"), legacy(name) || "subagent", name);
      assert.equal(slug(name, "resume"), legacy(name) || "resume", name);
    }
    assert.equal(slug(undefined, "subagent"), "subagent");
    assert.equal(slug("My Child", "subagent"), "my-child");
    mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-06T20:52:32.123Z") });
    try {
      assert.equal(stamp(), "2026-12-06T20-52-32");
      assert.equal(stamp(), new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19));
    } finally {
      mock.timers.reset();
    }
  });

  it("passes the work order goal to persistent children on launch and resume", () => {
    assert.deepEqual(goalEnvParts(true, "Intent: x\nGoal: Ship it\n"), [`PI_SUBAGENT_GOAL=${shellEscape("Ship it")}`]);
    assert.deepEqual(goalEnvParts(true, "no header"), []);
    assert.deepEqual(goalEnvParts(false, "Goal: Ship it"), []);
  });

  describe("buildChildCommand", () => {
    const loadout = {
      agent: "repo", toolAllowlist: null, model: null, thinking: null, systemPromptMode: null, identity: null,
      spawnable: ["scout"], autoExit: false, cwd: "/tmp/repo", agentDir: "/tmp/agent", intent: "fix", sourceCwd: "/tmp/src",
    };
    const build = (dir: string, resume: boolean) => buildChildCommand({
      id: resume ? "r1" : "s1", name: "svc", surface: "%7", sessionFile: join(dir, "child.jsonl"), artifactDir: dir, loadout,
      order: resume ? "wo-2" : "wo-1", task: "Goal: Ship it", prompt: "Goal: Ship it", autoExit: false, interactive: true,
      cwd: "/tmp/repo", startTime: 0, resume,
    });
    const envKeys = (command: string) => [...command.matchAll(/(?:^| )(PI_[A-Z_]+)=/g)].map((m) => m[1]);

    it("gives spawn and resume the same env, including PI_SUBAGENT_SURFACE", () => {
      withTempDir((dir) => {
        const spawn = build(dir, false);
        const resume = build(dir, true);
        assert.deepEqual(envKeys(resume.command), envKeys(spawn.command));
        assert.ok(resume.command.includes(`PI_SUBAGENT_SURFACE=${shellEscape("%7")}`));
        assert.ok(resume.command.includes("PI_SUBAGENT_ORDER=wo-2"));
        assert.ok(resume.command.includes(`PI_SUBAGENT_GOAL=${shellEscape("Ship it")}`));
        assert.ok(resume.command.startsWith(`cd ${shellEscape("/tmp/repo")} && `));
      });
    });

    it("passes the top lead's pane down every level as PI_SUBAGENT_LEAD_PANE (P1-7)", () => {
      withTempDir((dir) => {
        const restore = [restoreEnvVar.bind(null, "TMUX_PANE", process.env.TMUX_PANE), restoreEnvVar.bind(null, "PI_SUBAGENT_LEAD_PANE", process.env.PI_SUBAGENT_LEAD_PANE)];
        try {
          // The lead: its own pane.
          process.env.TMUX_PANE = "%3";
          delete process.env.PI_SUBAGENT_LEAD_PANE;
          assert.ok(build(dir, false).command.includes(`PI_SUBAGENT_LEAD_PANE=${shellEscape("%3")}`));
          // A child launching a grandchild: the lead's pane, not its own.
          process.env.TMUX_PANE = "%8";
          process.env.PI_SUBAGENT_LEAD_PANE = "%3";
          assert.ok(build(dir, true).command.includes(`PI_SUBAGENT_LEAD_PANE=${shellEscape("%3")}`));
        } finally {
          for (const undo of restore) undo();
        }
      });
    });

    it("keeps the spawn and resume file names and builds the same running record", () => {
      withTempDir((dir) => {
        const spawn = build(dir, false);
        const resume = build(dir, true);
        assert.equal(spawn.script.scriptPath, join(dir, "subagent-scripts", "svc-s1.sh"));
        assert.match(resume.script.scriptPath, /subagent-scripts\/svc-resume-\d+-r1\.sh$/);
        assert.match(spawn.command, /context\/svc-[\d-T]+-s1\.md/);
        assert.match(resume.command, /subagent-resume\/svc-[\d-T]+-r1\.md/);
        assert.match(resume.script.scriptPreamble, /# Resume message file: /);
        const { statusState: _a, id: _b, launchScriptFile: _c, activityFile: _d, exitFile: _i, errorFile: _k, ...record } = spawn.running;
        const { statusState: _e, id: _f, launchScriptFile: _g, activityFile: _h, exitFile: _j, errorFile: _l, ...resumed } = resume.running;
        assert.equal(spawn.running.errorFile, `${spawn.script.scriptPath}.error.json`);
        assert.equal(spawn.running.exitFile, `${spawn.script.scriptPath}.exit-code`);
        assert.equal(resume.running.exitFile, `${resume.script.scriptPath}.exit-code`);
        assert.deepEqual(resumed, record);
        assert.deepEqual(record, {
          name: "svc", task: "Goal: Ship it", agent: "repo", surface: "%7", startTime: 0, sessionFile: join(dir, "child.jsonl"),
          interactive: true, persistent: true, cwd: "/tmp/repo", sourceCwd: "/tmp/src", intent: "fix",
        });
      });
    });

    it("gives names that share a slug their own prompt, identity and script files (A1-04)", () => {
      withTempDir((dir) => {
        // `API` and `api` pass the name check but slug alike; launched in the same second they shared every file.
        const launch = (id: string, name: string, resume: boolean) => buildChildCommand({
          id, name, surface: "%7", sessionFile: join(dir, `${id}.jsonl`), artifactDir: dir,
          loadout: { ...loadout, identity: `identity of ${name}`, systemPromptMode: "append" },
          order: "wo-1", task: `order for ${name}`, prompt: `order for ${name}`, autoExit: false, interactive: true,
          cwd: "/tmp/repo", startTime: 0, resume,
        });
        for (const resume of [false, true]) {
          const first = launch("a1", "API", resume);
          const second = launch("b2", "api", resume);
          const files = (built: ReturnType<typeof launch>) => [...built.command.matchAll(/'@?([^' ]+\.md)'/g)].map((m) => m[1].replace(/^@/, ""));
          assert.equal(files(first).length, 2, first.command);
          for (const [i, file] of files(first).entries()) assert.notEqual(file, files(second)[i]);
          assert.notEqual(first.script.scriptPath, second.script.scriptPath);
          // The first child's command still reads the first child's order and identity.
          assert.deepEqual(files(first).map((file) => readFileSync(file, "utf8")).sort(), ["identity of API", "order for API"]);
        }
      });
    });

    it("writes Pi's exit code to the launch's exit-code file and prints no done line (A2-9)", () => {
      withTempDir((dir) => {
        const bin = join(dir, "bin");
        mkdirSync(bin);
        writeFileSync(join(bin, "pi"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
        const built = buildChildCommand({
          id: "s1", name: "svc", surface: "%7", sessionFile: join(dir, "child.jsonl"), artifactDir: dir, loadout: { ...loadout, cwd: dir },
          order: "wo-1", task: "Goal: Ship it", autoExit: false, interactive: true, cwd: dir, startTime: 0,
        });
        const exitFile = built.running.exitFile!;
        assert.ok(exitFile);
        mkdirSync(dirname(exitFile), { recursive: true }); // sendLongCommand makes it when it writes the script.
        const run = spawnSync("bash", ["-c", built.command], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
        assert.equal(run.status, 0, run.stderr);
        assert.equal(readFileSync(exitFile, "utf8").trim(), "3");
        assert.ok(!existsSync(`${exitFile}.tmp`));
        assert.ok(!`${built.command}${run.stdout}`.includes(["SUBAGENT", "DONE"].join("_")));
      });
    });

    it("A2-9 review: a script that can't write the exit-code file sets the pane's exit option instead", () => {
      withTempDir((dir) => {
        const bin = join(dir, "bin");
        mkdirSync(bin);
        writeFileSync(join(bin, "pi"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
        writeFileSync(join(bin, "tmux"), `#!/bin/sh\necho "$*" >> '${join(dir, "tmux.log")}'\n`, { mode: 0o755 });
        const built = buildChildCommand({
          id: "s1", name: "svc", surface: "%7", sessionFile: join(dir, "child.jsonl"), artifactDir: dir, loadout: { ...loadout, cwd: dir },
          order: "wo-1", task: "Goal: Ship it", autoExit: false, interactive: true, cwd: dir, startTime: 0,
        });
        // No scripts directory: the exit-code write fails.
        const run = spawnSync("bash", ["-c", built.command], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
        assert.equal(run.status, 0, run.stderr);
        assert.equal(run.stderr, "");
        assert.ok(!existsSync(built.running.exitFile!));
        assert.equal(readFileSync(join(dir, "tmux.log"), "utf8"), "set-option -p -t %7 @pi-child-exit 3\n");
      });
    });

    it("A2-9 review: a launch starts without a reused script's exit state and gives the child its own error sidecar", () => {
      withTempDir((dir) => {
        const stale = [join(dir, "subagent-scripts", "svc-s1.sh.exit-code"), join(dir, "subagent-scripts", "svc-s1.sh.error.json")];
        mkdirSync(join(dir, "subagent-scripts"));
        for (const file of stale) writeFileSync(file, "0\n");
        const built = build(dir, false);
        assert.deepEqual([built.running.exitFile, built.running.errorFile], stale);
        for (const file of stale) assert.ok(!existsSync(file), file);
        assert.ok(built.command.includes(`PI_SUBAGENT_ERROR_FILE=${shellEscape(stale[1])}`));
      });
    });
  });

  it("resumes persistent sessions as persistent, others as autonomous", () => {
    assert.deepEqual(resolveResumeLaunchBehavior({ autoExit: false }), { autoExit: false, interactive: true });
    assert.deepEqual(resolveResumeLaunchBehavior({ autoExit: true }), { autoExit: true, interactive: false });
  });

  it("ships a persistent repo agent with the full default toolset", () => {
    const repo = discoverAgentDefinitions().find((a: any) => a.name === "repo");
    assert.ok(repo);
    assert.equal(repo.autoExit, false);
    assert.equal(repo.tools, undefined);
  });
});

it("detaches both auto-exit and persistent pane watchers on reload", () => {
  assert.equal(shouldCloseAfterWatchError(false, AbortSignal.abort()), false);
  assert.equal(shouldCloseAfterWatchError(true, AbortSignal.abort()), false);
  assert.equal(shouldCloseAfterWatchError(false, AbortSignal.abort(CLOSE_ON_SHUTDOWN)), true);
  assert.equal(shouldCloseAfterWatchError(true, AbortSignal.abort(CLOSE_ON_SHUTDOWN)), false);
});

describe("lead spawn: clone on demand, empty repos, context files (LD-4, LD-5)", () => {
  const checkout = () => import("../pi-extension/subagents/checkout.ts");
  const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
  let root = "";
  let savedWorkspace: string | undefined;
  let savedTmux: string | undefined;
  const git = async (cwd: string, ...args: string[]) => {
    const { execFileSync } = await import("node:child_process");
    return execFileSync("git", ["-C", cwd, "-c", "user.name=Pi Test", "-c", "user.email=pi-test@example.invalid", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  };
  /** A bare repo standing in for the remote; `seed` pushes one commit to `main`. */
  const bareRemote = async (name: string, seed: boolean) => {
    const bare = join(root, "remotes", `${name}.git`);
    mkdirSync(bare, { recursive: true });
    await git(bare, "init", "-q", "--bare", "-b", "main");
    if (seed) {
      const work = join(root, "seed", name);
      mkdirSync(work, { recursive: true });
      await git(work, "init", "-q", "-b", "main");
      writeFileSync(join(work, "README.md"), "seed\n");
      await git(work, "add", "README.md");
      await git(work, "commit", "-qm", "seed");
      await git(work, "push", "-q", bare, "main");
    }
    return `file://${bare}`;
  };
  const runningMap = runningSubagents as Map<string, any>;
  // The tool paths check for tmux before approval; without it those cases are skipped.
  const tmuxInstalled = spawnSync("sh", ["-c", "command -v tmux"]).status === 0;
  const hasTmux = () => tmuxInstalled;

  beforeEach(() => {
    root = canonicalDir(createTestDir("pi-lead-spawn-"));
    savedWorkspace = process.env.PI_FLOCK_WORKSPACE;
    savedTmux = process.env.TMUX;
    process.env.PI_FLOCK_WORKSPACE = join(root, "workspace");
    // A socket that doesn't exist: the tool passes its tmux check, but no test can reach a real tmux server.
    process.env.TMUX = join(root, "no-tmux-socket") + ",0,0";
    runningMap.clear();
  });
  afterEach(() => {
    restoreEnvVar("PI_FLOCK_WORKSPACE", savedWorkspace);
    restoreEnvVar("TMUX", savedTmux);
    runningMap.clear();
    rmSync(root, { recursive: true, force: true });
  });

  /** Drive the `subagent` or `subagent_message` tool up to the approval preview, then approve or cancel. */
  /** A Pi model registry where `models` maps `provider/id` to whether it has auth; unlisted models are unknown. */
  const fakeRegistry = (models: Record<string, boolean>) => ({
    find: (provider: string, id: string) => (`${provider}/${id}` in models ? { provider, id, reasoning: true } : undefined),
    hasConfiguredAuth: (model: { provider: string; id: string }) => models[`${model.provider}/${model.id}`],
    getError: () => undefined,
  });
  /** Every model is known and has auth. */
  const allAvailable = { find: (provider: string, id: string) => ({ provider, id, reasoning: true }), hasConfiguredAuth: () => true, getError: () => undefined };
  const defaultModel = { provider: "openai", id: "gpt-default", reasoning: true, thinkingLevelMap: {} };

  async function runTool(toolName: string, params: Record<string, unknown>, opts: { approve?: boolean; goal?: object; cwd?: string; modelRegistry?: object } = {}) {
    const { api, registeredTools } = createMockExtensionApi();
    api.getActiveTools = () => ["subagent"];
    (subagentsModule as any).default(api);
    const tool = registeredTools.find((t) => t.name === toolName);
    const sessionDir = join(root, "lead-sessions");
    mkdirSync(sessionDir, { recursive: true });
    const previews: string[] = [];
    const branch = opts.goal ? [{ type: "custom", customType: "pi-orchestrator-goal", data: opts.goal }] : [];
    const ctx = {
      cwd: opts.cwd ?? root, hasUI: true, modelRegistry: opts.modelRegistry ?? allAvailable, model: defaultModel,
      sessionManager: { getSessionFile: () => join(sessionDir, "lead.jsonl"), getSessionDir: () => sessionDir, getSessionId: () => "lead", getBranch: () => branch },
      ui: {
        notify() {}, setStatus() {}, setWidget() {},
        custom: (factory: Function) => new Promise((done) => {
          const component = factory({ terminal: { rows: 400 }, requestRender() {} }, {}, {}, done);
          // The frame body only: drop the title and hint rows and the side borders.
          previews.push(component.render(400).slice(1, -1).map((line: string) => strip(line).replace(/^│ ?| *│$/g, "").trimEnd()).join("\n"));
          component.handleInput(opts.approve ? "\r" : "\x1b");
          component.dispose();
        }),
      },
    };
    const result = await tool.execute("call", params, undefined, undefined, ctx);
    return { result, previews, sessionDir };
  }

  it("names the clone after the repo for https, ssh and file URLs, and rejects anything else", async () => {
    const { repoName } = await checkout();
    assert.equal(repoName("https://example.com/group/new-service.git"), "new-service");
    assert.equal(repoName("git@example.com:group/sub/new-service.git"), "new-service");
    assert.equal(repoName("ssh://git@example.com/group/new-service"), "new-service");
    assert.equal(repoName("file:///tmp/remotes/svc.git"), "svc");
    for (const bad of ["new-service", "/tmp/svc.git", "https://example.com/", "https://example.com/a b.git", "https://example.com/.."]) {
      assert.equal(repoName(bad), undefined, bad);
    }
  });

  it("clones into the workspace root, reuses a clone with the same origin by fetching, and refuses a different origin", async () => {
    const { planClone, ensureClone } = await checkout();
    const url = await bareRemote("svc", true);
    const plan = planClone(url);
    assert.deepEqual(plan, { path: join(root, "workspace", "svc"), cwd: join(root, "workspace", "svc"), exists: false });
    assert.equal(await ensureClone(url, plan.path), "cloned");
    assert.equal(readFileSync(join(plan.path, "README.md"), "utf8"), "seed\n");
    // The same origin, with or without `.git`, is reused and fetched, never re-cloned.
    assert.equal(planClone(url.replace(/\.git$/, "")).exists, true);
    writeFileSync(join(plan.path, "local.txt"), "kept");
    assert.equal(await ensureClone(url, plan.path), "fetched");
    assert.equal(readFileSync(join(plan.path, "local.txt"), "utf8"), "kept");
    // cwd wins when it is the clone or inside it; outside it is an error.
    assert.equal(planClone(url, join(plan.path, "pkg")).cwd, join(plan.path, "pkg"));
    assert.throws(() => planClone(url, join(root, "elsewhere")), /must be .*svc or lie inside it/);
    // A different repo with the same name: error, nothing touched.
    const other = await bareRemote(join("other", "svc"), true);
    assert.throws(() => planClone(other), new RegExp(`is a clone of ${url.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}, not `));
    mkdirSync(join(root, "workspace", "plain"));
    assert.throws(() => planClone("https://example.com/g/plain.git"), /not a Git clone with an origin/);
    assert.throws(() => planClone("not a url"), /git URL/);
  });

  it("rechecks the checkout before reusing it: a clone of another origin that appeared or changed after planning is refused (A1-09)", async () => {
    const { planClone, ensureClone } = await checkout();
    const url = await bareRemote("racy", true);
    const other = await bareRemote(join("other", "racy"), true);
    const plan = planClone(url);
    assert.equal(plan.exists, false);
    // Between preview and approval another launch clones a different repo of the same name there.
    await git(root, "clone", "-q", other, plan.path);
    await assert.rejects(ensureClone(url, plan.path), /is a clone of .*other.*racy.*, not /);
    // A checkout that passed planning but had its origin changed before approval is refused too.
    await git(plan.path, "remote", "set-url", "origin", url);
    assert.equal(planClone(url).exists, true);
    await git(plan.path, "remote", "set-url", "origin", other);
    await assert.rejects(ensureClone(url, plan.path), /is a clone of /);
    // A plain directory is not fetched as if it were the clone.
    const plain = join(root, "workspace", "plain-racy");
    mkdirSync(plain);
    await assert.rejects(ensureClone(url, plain), /not a Git clone with an origin/);
  });

  it("refuses an explicit name a closed or live child has, ignoring case, and keeps the closed child's handle (UX2-04)", async () => {
    const tmux = fakeTmux();
    try {
      const sessionDir = join(root, "lead-sessions");
      const artifactDir = join(sessionDir, "artifacts", "lead");
      mkdirSync(artifactDir, { recursive: true });
      const closed = { sessionFile: join(root, "api-session.jsonl"), sessionId: "api-1", lastOrder: 3 };
      writeFileSync(join(artifactDir, "subagent-registry.json"), JSON.stringify({ api: closed }));
      for (const name of ["api", "API"]) {
        const { result } = await runTool("subagent", { agent: "repo", name, task: "Goal: new work" });
        assert.equal(result.details.error, "child name in use", name);
        assert.match(result.content[0].text, /A closed child is already named "api" \(names ignore case\)\. Reopen it with subagent_message\(\{ name: "api", message \}\) or dashboard `m`/);
      }
      assert.deepEqual(JSON.parse(readFileSync(join(artifactDir, "subagent-registry.json"), "utf8")), { api: closed });
      runningMap.set("w1", { id: "w1", name: "Web", task: "", surface: "%9", startTime: 0, sessionFile: "web.jsonl", interactive: false, cwd: join(root, "web"), statusState: createStatusState({ startTimeMs: 0 }) });
      const { result } = await runTool("subagent", { agent: "repo", name: "web", task: "Goal: new work" });
      assert.match(result.content[0].text, /A live child is already named "Web" \(names ignore case\)\. Message it with subagent_message\(\{ name: "Web" \}\)/);
      // Generated names skip taken names ignoring case too.
      assert.equal(uniqueRunningName("API", new Set(["api"])), "API-2");
    } finally {
      tmux.restore();
    }
  });

  it("defaults the workspace root to ~/workspace", async () => {
    const { workspaceRoot } = await checkout();
    delete process.env.PI_FLOCK_WORKSPACE;
    assert.equal(workspaceRoot(), canonicalDir(join(homedir(), "workspace")));
  });

  it("returns a clone failure as a tool error after approval and never creates a pane", async () => {
    if (!hasTmux()) return;
    const url = `file://${join(root, "remotes", "missing.git")}`;
    const { result, previews } = await runTool("subagent", { agent: "repo", name: "svc", task: "Goal: build it", repo: url }, { approve: true });
    assert.equal(previews.length, 1);
    assert.match(previews[0], new RegExp(`Clone: ${url.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")} → `));
    assert.equal(result.details.error, "clone failed");
    assert.match(result.content[0].text, /^Could not clone .*missing\.git into .*workspace\/missing: [\s\S]+\nNo pane created\.$/);
    assert.equal(runningMap.size, 0);
    assert.equal(existsSync(join(root, "workspace", "missing")), false);
  });

  it("detects repos without commits: fresh git init, empty remote, and not after the first commit", async () => {
    const { hasNoCommits, remoteIsEmpty, ensureClone } = await checkout();
    const local = join(root, "local");
    mkdirSync(local);
    assert.equal(hasNoCommits(local), false, "not a Git checkout");
    await git(local, "init", "-q");
    assert.equal(hasNoCommits(local), true);
    writeFileSync(join(local, "a.txt"), "a");
    await git(local, "add", "a.txt");
    await git(local, "commit", "-qm", "first");
    assert.equal(hasNoCommits(local), false);
    const empty = await bareRemote("empty", false);
    assert.equal(await remoteIsEmpty(empty), true);
    assert.equal(await remoteIsEmpty(await bareRemote("seeded", true)), false);
    assert.equal(await remoteIsEmpty(`file://${join(root, "nowhere.git")}`), false, "unreachable is not empty; the clone reports it");
    const clone = join(root, "workspace", "empty");
    assert.equal(await ensureClone(empty, clone), "cloned");
    assert.equal(hasNoCommits(clone), true);
  });

  it("launches into an empty checkout without a worktree, also with worktree: true", async () => {
    if (!hasTmux()) return;
    const { EMPTY_REPO_ORDER, EMPTY_REPO_PREVIEW } = await checkout();
    const repo = join(root, "fresh");
    mkdirSync(repo);
    await git(repo, "init", "-q");
    for (const extra of [{}, { worktree: true }, { intent: "first" }]) {
      const { result, previews } = await runTool("subagent", { agent: "repo", name: "svc", task: "Goal: scaffold", cwd: repo, ...extra });
      assert.equal(result.details.error, "approval required", JSON.stringify(extra));
      assert.match(previews[0], new RegExp(`^${EMPTY_REPO_PREVIEW}$`, "m"));
      assert.doesNotMatch(previews[0], /Git worktree/);
      assert.ok(previews[0].replace(/\n/g, " ").includes(EMPTY_REPO_ORDER.slice(0, 60)));
    }
    assert.equal(existsSync(join(repo, ".worktrees")), false);
    // A second spawn before anything is committed: the existing "occupied" error, worktree or not.
    runningMap.set("e1", { id: "e1", name: "first", persistent: true, cwd: repo, sessionFile: join(root, "e1.jsonl"), statusState: createStatusState({ startTimeMs: 0 }) });
    for (const extra of [{}, { worktree: true }, { intent: "second" }]) {
      const { result, previews } = await runTool("subagent", { agent: "repo", name: "other", task: "Goal: more", cwd: repo, ...extra });
      assert.deepEqual(result.details, { error: "occupied", existing: "first" }, JSON.stringify(extra));
      assert.equal(previews.length, 0);
    }
  });

  it("accepts intent and worktree for any persistent profile (ops) and rejects them for auto-exit ones", async () => {
    const repo = join(root, "infra");
    mkdirSync(repo);
    await git(repo, "init", "-q");
    const rejected = await runTool("subagent", { agent: "scout", name: "look", task: "x", cwd: repo, intent: "deploy" });
    assert.equal(rejected.result.details.error, "invalid intent profile");
    assert.equal(rejected.result.content[0].text, "Intent and worktree options require a persistent profile (e.g. repo, ops).");
    assert.equal(rejected.previews.length, 0);
    if (!hasTmux()) return;
    for (const extra of [{ intent: "deploy" }, { worktree: true }]) {
      const { result, previews } = await runTool("subagent", { agent: "ops", name: "infra", task: "Goal: plan", cwd: repo, ...extra });
      assert.equal(result.details.error, "approval required", JSON.stringify(extra));
      assert.match(previews[0], /^Profile: ops$/m);
    }
  });

  it("previews a not-yet-cloned empty remote as a clone with no worktree", async () => {
    if (!hasTmux()) return;
    const { EMPTY_REPO_PREVIEW } = await checkout();
    const url = await bareRemote("brand-new", false);
    const { result, previews } = await runTool("subagent", { agent: "repo", name: "svc", task: "Goal: scaffold", repo: url, worktree: true });
    assert.equal(result.details.error, "approval required");
    const lines = previews[0].split("\n");
    assert.deepEqual(lines.slice(0, 5), ["Profile: repo", "Model: github-copilot/claude-opus-5.5 · thinking high", `Clone: ${url} → ${join(root, "workspace", "brand-new")}`, `Directory: ${join(root, "workspace", "brand-new")}`, EMPTY_REPO_PREVIEW]);
    assert.equal(existsSync(join(root, "workspace", "brand-new")), false, "nothing is cloned before approval");
  });

  it("JB-1: refuses a bad worktree branch before any preview, pane or worktree, and previews the branch", async () => {
    const { statusConfig } = await import("../pi-extension/subagents/state.ts");
    const repo = join(root, "svc");
    mkdirSync(repo);
    await git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), "seed\n");
    await git(repo, "add", "README.md");
    await git(repo, "commit", "-qm", "seed");
    await git(repo, "branch", "fix/ABC-2");
    const spawn = (extra: object) => runTool("subagent", { agent: "repo", name: "svc", task: "Goal: x", cwd: repo, ...extra });
    const refusals: Array<[object, RegExp]> = [
      [{ branch: "feat/ABC-1" }, /^branch names a new worktree's branch, but this launch creates no worktree\. Pass worktree: true, or drop branch\. No pane or worktree created\.$/],
      [{ worktree: true, branch: "feat/a b" }, /^"feat\/a b" is not a valid Git branch name\. No pane or worktree created\.$/],
      [{ worktree: true, branch: "fix/ABC-2" }, /^Branch fix\/ABC-2 already exists\. No pane or worktree created\.$/],
      [{ worktree: true, branch: "main" }, /^Branch main is already checked out in \S+svc\. No pane or worktree created\.$/],
      [{ worktree: true, branch: "feature/ABC-3" }, /^"feature\/ABC-3" does not match the configured worktrees\.branchPattern .* No pane or worktree created\.$/],
    ];
    try {
      for (const [extra, error] of refusals) {
        // The pattern (config worktrees.branchPattern) is checked after the name, before the repo's branches.
        if (error.source.includes("branchPattern")) statusConfig.branchPattern = /^(feat|fix|refactor|test|docs|ci|chore)\/[A-Z][A-Z0-9]+-[0-9]+$/;
        const { result, previews } = await spawn(extra);
        assert.equal(result.details.error, "invalid branch", JSON.stringify(extra));
        assert.match(result.content[0].text, error, JSON.stringify(extra));
        assert.equal(previews.length, 0);
      }
      assert.equal(existsSync(join(repo, ".worktrees")), false, "nothing created");
      assert.equal(await git(repo, "branch", "--format=%(refname:short)"), "fix/ABC-2\nmain");
      if (!hasTmux()) return;
      const named = await spawn({ worktree: true, branch: "feat/ABC-1" });
      assert.equal(named.result.details.error, "approval required");
      assert.match(named.previews[0], /^Creates a branch and Git worktree under the main checkout’s \.worktrees\/ from committed HEAD\.\nBranch: feat\/ABC-1$/m);
      const generated = await spawn({ worktree: true });
      assert.match(generated.previews[0], /^Branch: pi-intent\/svc-<id>$/m);
    } finally {
      delete statusConfig.branchPattern;
    }
  });

  it("rv-16 P1-2: a bad worktrees.branchPattern refuses named-branch launches only, and the lead is told at startup and in the dashboard", async () => {
    const { statusConfig } = await import("../pi-extension/subagents/state.ts");
    const { dashboardView } = await import("../pi-extension/subagents/panel.ts");
    const repo = join(root, "svc");
    mkdirSync(repo);
    await git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), "seed\n");
    await git(repo, "add", "README.md");
    await git(repo, "commit", "-qm", "seed");
    statusConfig.branchPatternError = "Invalid regular expression: /(/: Unterminated group";
    try {
      const { result, previews } = await runTool("subagent", { agent: "repo", name: "svc", task: "Goal: x", cwd: repo, worktree: true, branch: "feat/ABC-1" });
      assert.equal(result.details.error, "invalid branch");
      assert.equal(result.content[0].text, "Named-branch launches are off: fix worktrees.branchPattern in config.json: Invalid regular expression: /(/: Unterminated group. No pane or worktree created.");
      assert.equal(previews.length, 0);
      assert.equal(existsSync(join(repo, ".worktrees")), false);
      const notes: string[] = [];
      const { api, fire } = createMockExtensionApi();
      api.getActiveTools = () => [];
      api.setActiveTools = () => {};
      (subagentsModule as any).default(api);
      const saved = process.env.PI_SUBAGENT_SESSION;
      delete process.env.PI_SUBAGENT_SESSION;
      try {
        fire("session_start", {}, { hasUI: true, ui: { setStatus() {}, setWidget() {}, notify: (text: string, level: string) => notes.push(`${level}:${text}`) }, sessionManager: { getBranch: () => [] } });
      } finally {
        restoreEnvVar("PI_SUBAGENT_SESSION", saved);
      }
      assert.deepEqual(notes, ["warning:pi-flock config: fix worktrees.branchPattern in config.json: Invalid regular expression: /(/: Unterminated group. Named-branch worktree launches are refused until then."]);
      assert.equal(dashboardView([], { flockOn: true, autoSpawn: false }).configError, "fix worktrees.branchPattern in config.json: Invalid regular expression: /(/: Unterminated group");
      if (!hasTmux()) return;
      const plain = await runTool("subagent", { agent: "repo", name: "svc", task: "Goal: x", cwd: repo, worktree: true });
      assert.equal(plain.result.details.error, "approval required", "launches without branch still work");
    } finally {
      delete statusConfig.branchPatternError;
    }
  });

  it("rv-16 P1-3: a branch that can't be honoured is refused, never sent to the child already in the checkout", async () => {
    const repo = join(root, "busy");
    mkdirSync(repo);
    await git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), "seed\n");
    await git(repo, "add", "README.md");
    await git(repo, "commit", "-qm", "seed");
    runningMap.set("b1", { id: "b1", name: "svc", intent: "api", persistent: true, cwd: repo, sessionFile: join(root, "b1.jsonl"), statusState: createStatusState({ startTimeMs: 0 }) });
    for (const extra of [{}, { name: "svc" }, { name: "svc", intent: "api" }]) {
      const { result, previews } = await runTool("subagent", { agent: "repo", task: "Goal: x", cwd: repo, branch: "feat/ABC-1", ...extra });
      assert.equal(result.details.error, "invalid branch", JSON.stringify(extra));
      assert.match(result.content[0].text, /^branch feat\/ABC-1 can't be honoured: this launch would go to the running child "svc" in \S+busy instead of a new worktree\. Pass worktree: true \(with a new intent, if any\), or drop branch\. Nothing sent; no pane or worktree created\.$/, JSON.stringify(extra));
      assert.equal(previews.length, 0);
    }
    assert.equal((await import("../pi-extension/subagents/child-inbox.ts")).inboxPending(join(root, "b1.jsonl")), false, "no order queued for svc");
  });

  it("rv-16 P1-4: a repo launch refuses the remote's default branch before cloning", async () => {
    const url = await bareRemote("seeded-default", true);
    const { result, previews } = await runTool("subagent", { agent: "repo", name: "svc", task: "Goal: x", repo: url, worktree: true, branch: "main" });
    assert.equal(result.details.error, "invalid branch");
    assert.equal(result.content[0].text, "Branch main is the default branch of " + url + ": the clone creates it locally. No pane or worktree created.");
    assert.equal(previews.length, 0);
    assert.equal(existsSync(join(root, "workspace", "seeded-default")), false, "nothing cloned");
  });

  it("builds the preview lines with a home-relative clone path, worktree note and read-first list", async () => {
    const { launchPreviewLines, EMPTY_REPO_PREVIEW } = await checkout();
    const clonePath = join(homedir(), "workspace", "svc");
    assert.deepEqual(launchPreviewLines({ agent: "repo", directory: clonePath, clone: "git@example.com:g/svc.git", clonePath, empty: true, isolate: false, readFirst: ["/notes/handoff.md", "/notes/handoff.md"], model: "Model: m" }), [
      "Profile: repo",
      "Model: m",
      "Clone: git@example.com:g/svc.git → ~/workspace/svc",
      "Directory: ~/workspace/svc",
      EMPTY_REPO_PREVIEW,
      "Read first:",
      "  /notes/handoff.md",
    ]);
    assert.deepEqual(launchPreviewLines({ agent: "repo", directory: "/r", intent: "api", empty: false, isolate: true, readFirst: [], model: "Model: m", modelNotes: ["note"] }), [
      "Profile: repo", "Model: m", "note", "Directory: /r", "Intent: api", "Creates a branch and Git worktree under the main checkout’s .worktrees/ from committed HEAD.",
    ]);
    assert.deepEqual(launchPreviewLines({ agent: "repo", directory: "/r", empty: false, isolate: true, branch: "feat/ABC-1", readFirst: [], model: "Model: m" }).slice(-2), [
      "Creates a branch and Git worktree under the main checkout’s .worktrees/ from committed HEAD.", "Branch: feat/ABC-1",
    ]);
  });

  it("validates context_files and lists them, not their contents, under Read these first", async () => {
    const { checkContextFiles, expandHome, withReadFirst } = await checkout();
    const handoff = join(root, "HANDOFF.md");
    writeFileSync(handoff, "secret context");
    assert.deepEqual(checkContextFiles([handoff]), { files: [handoff] });
    assert.equal(expandHome("~/x/y.md"), join(homedir(), "x", "y.md"));
    const missing = join(root, "missing.md");
    assert.match(checkContextFiles([handoff, missing, "relative.md"]).error!, new RegExp(`Not found or not readable: ${missing.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}, relative\\.md$`));
    assert.equal(withReadFirst("Goal: x\n", [handoff, handoff]), `Goal: x\n\nRead these first:\n- ${handoff}`);
    assert.equal(withReadFirst("Goal: x", []), "Goal: x");
    if (!hasTmux()) return;
    const bad = await runTool("subagent", { agent: "repo", name: "svc", task: "Goal: x", cwd: root, context_files: [missing] });
    assert.equal(bad.result.details.error, "invalid context_files");
    assert.match(bad.result.content[0].text, /missing\.md/);
    assert.equal(bad.previews.length, 0);
    const notes = join(root, "lead-notes.md");
    writeFileSync(notes, "house rules");
    const { previews } = await runTool("subagent", { agent: "repo", name: "svc", task: "Goal: x", cwd: root, context_files: [handoff] }, { goal: { objective: "o", criteria: [], status: "active", notes } });
    assert.ok(previews[0].includes(`Read first:\n  ${handoff}\n  ${notes}`), previews[0]);
    assert.ok(previews[0].includes(`Goal: x\n\nRead these first:\n- ${handoff}\n- ${notes}`), previews[0]);
    assert.ok(!previews[0].includes("secret context"));
  });

  it("stores context_files in the loadout and lists them again, with lead notes, when the child reopens", async () => {
    const { launchSubagent } = await import("../pi-extension/subagents/launch.ts");
    const handoff = join(root, "HANDOFF.md");
    writeFileSync(handoff, "h");
    const sessionDir = join(root, "lead-sessions");
    mkdirSync(sessionDir, { recursive: true });
    const ctx = { cwd: root, sessionManager: { getSessionFile: () => join(sessionDir, "lead.jsonl"), getSessionDir: () => sessionDir, getSessionId: () => "lead" } };
    delete process.env.TMUX; // The loadout is written before the pane command; sending it then fails without tmux.
    await assert.rejects(launchSubagent({ agent: "repo", name: "svc", task: "Goal: x", cwd: root, context_files: [handoff] } as any, ctx, { surface: "%none" }), /tmux is required/);
    const childSessions = join(process.env.PI_CODING_AGENT_DIR!, "sessions", `--${root.replace(/^\//, "").replace(/[/\\:]/g, "-")}--`);
    const [sidecar] = readdirSync(childSessions).filter((file) => file.endsWith(".loadout.json"));
    const childSession = join(childSessions, sidecar.replace(/\.loadout\.json$/, ""));
    assert.deepEqual(readSubagentLoadout(childSession)?.contextFiles, [handoff]);
    rmSync(childSessions, { recursive: true, force: true });

    if (!hasTmux()) return;
    process.env.TMUX = join(root, "no-tmux-socket") + ",0,0";
    // Reopen through subagent_message: the first message lists the stored files and the goal's notes.
    const session = join(root, "svc.jsonl");
    writeFileSync(session, JSON.stringify({ type: "session", id: "svc-session" }) + "\n");
    writeSubagentLoadout(session, { agent: "repo", toolAllowlist: null, model: null, thinking: null, systemPromptMode: null, identity: null, spawnable: null, autoExit: false, cwd: root, contextFiles: [handoff], agentDir: null });
    registerName(join(sessionDir, "artifacts", "lead"), "svc", { sessionFile: session, sessionId: "svc-session", lastOrder: 1 });
    const notes = join(root, "lead-notes.md");
    writeFileSync(notes, "n");
    const { result, previews } = await runTool("subagent_message", { name: "svc", message: "Goal: follow-up" }, { goal: { objective: "o", criteria: [], status: "active", notes } });
    assert.match(result.content[0].text, /not approved/);
    assert.ok(previews[0].endsWith(`Goal: follow-up\n\nRead these first:\n- ${handoff}\n- ${notes}`), previews[0]);
  });

  it("refuses to reopen a closed child whose checkout was removed, before any preview (UX2-03)", async () => {
    if (!hasTmux()) return;
    const checkoutDir = join(root, "pruned");
    const session = join(root, "svc.jsonl");
    writeFileSync(session, JSON.stringify({ type: "session", id: "svc-session" }) + "\n");
    writeSubagentLoadout(session, { agent: "repo", toolAllowlist: null, model: null, thinking: null, systemPromptMode: null, identity: null, spawnable: null, autoExit: false, cwd: checkoutDir, agentDir: null });
    registerName(join(root, "lead-sessions", "artifacts", "lead"), "svc", { sessionFile: session, sessionId: "svc-session", lastOrder: 1 });
    const { result, previews } = await runTool("subagent_message", { name: "svc", message: "Goal: follow-up" });
    assert.equal(result.content[0].text, `Cannot reopen "svc": its checkout ${checkoutDir} was removed. Spawn a fresh child instead.`);
    assert.deepEqual(previews, []);
  });

  it("adds the goal's lead notes to orders sent to a running child, not to info or answers", async () => {
    if (!hasTmux()) return;
    const notes = join(root, "lead-notes.md");
    writeFileSync(notes, "n");
    const sessionFile = join(root, "run.jsonl");
    runningMap.set("r1", { id: "r1", name: "svc", persistent: true, cwd: root, surface: "%none", sessionFile, statusState: createStatusState({ startTimeMs: 0 }) });
    const goal = { objective: "o", criteria: [], status: "active", notes };
    await runTool("subagent_message", { name: "svc", message: "Goal: next" }, { goal });
    await runTool("subagent_message", { name: "svc", message: "fyi", kind: "info" }, { goal });
    await runTool("subagent_message", { name: "svc", message: "yes", kind: "answer", re: "q-1" }, { goal });
    await runTool("subagent_message", { name: "svc", message: "Goal: paused goal" }, { goal: { ...goal, status: "paused" } });
    const texts = queuedInbox(sessionFile).map((message) => message.text);
    assert.deepEqual(texts, [`Goal: next\n\nRead these first:\n- ${notes}`, "fyi", "yes", "Goal: paused goal"]);
  });

  it("adds the goal's lead notes to an order sent with dashboard m to a running child, not to info (S2-01)", async () => {
    const notes = join(root, "lead-notes.md");
    writeFileSync(notes, "n");
    const sessionFile = join(root, "run.jsonl");
    runningMap.set("r1", { id: "r1", name: "svc", persistent: true, cwd: root, surface: "%none", sessionFile, statusState: createStatusState({ startTimeMs: 0 }) });
    const { api, registeredCommands } = createMockExtensionApi();
    api.getActiveTools = () => ["subagent"];
    const sent: string[] = [];
    api.sendMessage = (message: any) => { sent.push(message.content); };
    (subagentsModule as any).default(api);
    const sessionDir = join(root, "lead-sessions");
    mkdirSync(sessionDir, { recursive: true });
    const branch = [{ type: "custom", customType: "pi-orchestrator-goal", data: { objective: "o", criteria: [], status: "active", notes } }];
    /** Dashboard `m` on svc (↓ past ⌂ Home, DX-8), then `select` picks the kind starting with `kind` and the editor returns `text`. */
    const send = (kind: string, text: string) => {
      const keys = ["m"];
      const ctx = {
        cwd: root, hasUI: true,
        sessionManager: { getSessionFile: () => join(sessionDir, "lead.jsonl"), getSessionDir: () => sessionDir, getSessionId: () => "lead", getBranch: () => branch },
        ui: {
          notify() {}, setStatus() {}, setWidget() {},
          select: async (_title: string, items: string[]) => items.find((item) => item.startsWith(kind)),
          editor: async () => text,
          custom: (factory: Function) => new Promise((done) => {
            const view = factory({ terminal: { rows: 40 }, requestRender() {} }, {}, {}, done);
            if (keys.length) view.handleInput("\x1b[B");
            view.handleInput(keys.shift() ?? "\x1b");
          }),
        },
      };
      return registeredCommands.find((c: any) => c.name === "flock").handler("", ctx);
    };
    await send("New order", "Goal: next");
    await send("Info", "fyi");
    assert.deepEqual(queuedInbox(sessionFile).map((message) => message.text), [`Goal: next\n\nRead these first:\n- ${notes}`, "fyi"]);
    // The lead's quiet note keeps the user's first line only.
    assert.deepEqual(sent, ['You sent order wo-1 to "svc": Goal: next', 'You sent info m-1 to "svc": fyi']);
  });

  describe("pinned model or the user's default (A2-22)", () => {
    const pin = "github-copilot/claude-opus-5.5";
    const fallbackNote = `model ${pin} unavailable → using your default openai/gpt-default`;

    it("keeps an available pin, swaps an unknown or unauthed one for the default, never an explicit one, and keeps the pin when the registry errors", async () => {
      const { resolveLaunchModel } = await import("../pi-extension/subagents/launch.ts");
      const ctx = (modelRegistry: object, model: object | null = defaultModel) => ({ modelRegistry, model }) as any;
      const profile = { model: pin, thinking: "high", explicit: false };
      assert.deepEqual(resolveLaunchModel(ctx(fakeRegistry({ [pin]: true })), profile), { model: pin, thinking: "high", notes: [] });
      for (const models of [{}, { [pin]: false }]) {
        assert.deepEqual(resolveLaunchModel(ctx(fakeRegistry(models)), profile), { model: "openai/gpt-default", thinking: "high", notes: [fallbackNote] }, JSON.stringify(models));
      }
      // The profile's thinking level only when the default supports it.
      for (const model of [{ provider: "openai", id: "plain", reasoning: false }, { provider: "openai", id: "plain", reasoning: true, thinkingLevelMap: { high: null } }]) {
        assert.deepEqual(resolveLaunchModel(ctx(fakeRegistry({}), model), profile), {
          model: "openai/plain", thinking: null,
          notes: [`model ${pin} unavailable → using your default openai/plain`, "thinking high not supported by openai/plain → dropped"],
        });
      }
      // The lead asked for this model: kept when available, an error when not.
      assert.deepEqual(resolveLaunchModel(ctx(fakeRegistry({ [pin]: true })), { ...profile, explicit: true }), { model: pin, thinking: "high", notes: [] });
      assert.deepEqual(resolveLaunchModel(ctx(fakeRegistry({ [pin]: false })), { ...profile, explicit: true }), {
        error: `Model ${pin} is unavailable (no auth configured for github-copilot). It was requested explicitly with \`model\`, so pi-flock won't swap in your default. Configure it in Pi, or launch without \`model\` to use the profile's model. No pane created.`,
      });
      assert.match((resolveLaunchModel(ctx(fakeRegistry({})), { ...profile, explicit: true }) as any).error, /unavailable \(not in Pi's model registry\)/);
      // A registry that throws, or failed to load models.json, can't rule the pin out: kept, with a note.
      const throwing = { find() { throw new Error("catalog offline"); } };
      assert.deepEqual(resolveLaunchModel(ctx(throwing), profile), { model: pin, thinking: "high", notes: [`model ${pin} not checked (model registry error: catalog offline) → keeping it`] });
      const unloaded = { ...fakeRegistry({}), getError: () => "models.json: bad JSON" };
      assert.deepEqual(resolveLaunchModel(ctx(unloaded), profile).notes, [`model ${pin} not checked (model registry error: models.json: bad JSON) → keeping it`]);
      // No default to fall back to; no pin, or a bare id Pi resolves itself: untouched.
      assert.match((resolveLaunchModel(ctx(fakeRegistry({}), null as any), profile) as any).error, /and you have no default model to use instead/);
      for (const model of [null, "claude-opus-5.5"]) {
        assert.deepEqual(resolveLaunchModel(ctx(throwing), { model, thinking: null, explicit: false }), { model, thinking: null, notes: [] });
      }
    });

    it("spawns and reopens on the default when the profile's model is unavailable, says so in the preview and result, and keeps the pin for later", async () => {
      const tmux = fakeTmux({ pane: null, tmux: "/tmp/fake,1,0", script: (LOG_ARGS) => `${LOG_ARGS}\n[ "$1" = split-window ] && echo %9\nexit 0` });
      const restoreEnv = setEnv({ PI_SUBAGENT_SHELL_READY_DELAY_MS: "0" });
      const stop = async () => {
        for (const running of runningMap.values()) running.abortController?.abort();
        for (let i = 0; runningMap.size && i < 500; i++) await new Promise((resolve) => setTimeout(resolve, 10));
        runningMap.clear();
      };
      try {
        const unavailable = fakeRegistry({});
        const repo = join(root, "svc");
        mkdirSync(repo);
        const spawn = await runTool("subagent", { agent: "repo", name: "svc", task: "Goal: x", cwd: repo }, { approve: true, modelRegistry: unavailable });
        assert.deepEqual(spawn.previews[0].split("\n").slice(0, 3), ["Profile: repo", "Model: openai/gpt-default · thinking high", fallbackNote]);
        assert.ok(spawn.result.content[0].text.endsWith(`\n${fallbackNote}`), spawn.result.content[0].text);
        assert.deepEqual(spawn.result.details.modelNotes, [fallbackNote]);
        assert.match(readFileSync(spawn.result.details.launchScriptFile, "utf8"), / --model 'openai\/gpt-default:high' /);
        const loadout = readSubagentLoadout(spawn.result.details.sessionFile)!;
        assert.deepEqual([loadout.model, loadout.thinking, loadout.explicitModel], [pin, "high", undefined], "the sidecar keeps the pin");
        await stop();

        // Reopen: the same rule, checked again.
        writeFileSync(spawn.result.details.sessionFile, JSON.stringify({ type: "session", id: "svc-session" }) + "\n");
        const reopen = await runTool("subagent_message", { name: "svc", message: "Goal: more" }, { approve: true, modelRegistry: unavailable });
        assert.deepEqual(reopen.previews[0].split("\n").slice(0, 3), [`Directory: ${repo}`, "Model: openai/gpt-default · thinking high", fallbackNote]);
        assert.ok(reopen.result.content[0].text.endsWith(`\n${fallbackNote}`), reopen.result.content[0].text);
        assert.match(readFileSync(reopen.result.details.launchScriptFile, "utf8"), / --model 'openai\/gpt-default:high' /);
        await stop();
        // Once the provider is set up, the reopen runs the pin again, with no note.
        const pinned = await runTool("subagent_message", { name: "svc", message: "Goal: again" }, { approve: true });
        assert.ok(!pinned.previews[0].includes("unavailable"), pinned.previews[0]);
        assert.deepEqual(pinned.previews[0].split("\n").slice(0, 2), [`Directory: ${repo}`, `Model: ${pin} · thinking high`]);
        assert.match(readFileSync(pinned.result.details.launchScriptFile, "utf8"), new RegExp(` --model '${pin}:high' `));
      } finally {
        await stop();
        restoreEnv();
        tmux.restore();
      }
    });

    it("names the launch model in the preview: profile pin, explicit model, or the user's default (UX-11)", async () => {
      const tmux = fakeTmux({ pane: null, tmux: "/tmp/fake,1,0", script: (LOG_ARGS) => `${LOG_ARGS}\nexit 0` });
      try {
        const model = async (params: object) => {
          const { result, previews } = await runTool("subagent", { name: "svc", task: "Goal: x", cwd: root, ...params });
          assert.equal(result.details.error, "approval required");
          return previews[0].split("\n").slice(0, 2);
        };
        assert.deepEqual(await model({ agent: "repo" }), ["Profile: repo", `Model: ${pin} · thinking high`]);
        assert.deepEqual(await model({ agent: "repo", model: "openai/gpt-explicit" }), ["Profile: repo", "Model: openai/gpt-explicit · thinking high"]);
        assert.deepEqual(await model({ agent: "helper" }), ["Profile: helper", "Model: openai/gpt-default (your default)"]);
        const { launchModelLine } = await import("../pi-extension/subagents/launch.ts");
        assert.equal(launchModelLine({ model: null, thinking: null, notes: [] }, null), "Model: your default");
      } finally {
        tmux.restore();
      }
    });

    it("fails a launch or reopen whose explicit model is unavailable, before any preview", async () => {
      const unavailable = fakeRegistry({ [pin]: false });
      const spawn = await runTool("subagent", { agent: "repo", name: "svc", task: "Goal: x", cwd: root, model: pin }, { modelRegistry: unavailable });
      assert.equal(spawn.result.details.error, "model unavailable");
      assert.match(spawn.result.content[0].text, /^Model github-copilot\/claude-opus-5\.5 is unavailable \(no auth configured for github-copilot\)\. It was requested explicitly/);
      assert.deepEqual(spawn.previews, []);

      const session = join(root, "svc.jsonl");
      writeFileSync(session, JSON.stringify({ type: "session", id: "svc-session" }) + "\n");
      writeSubagentLoadout(session, { agent: "repo", toolAllowlist: null, model: pin, thinking: "high", explicitModel: true, systemPromptMode: null, identity: null, spawnable: null, autoExit: false, cwd: root, agentDir: null });
      registerName(join(root, "lead-sessions", "artifacts", "lead"), "svc", { sessionFile: session, sessionId: "svc-session", lastOrder: 1 });
      const reopen = await runTool("subagent_message", { name: "svc", message: "Goal: more" }, { modelRegistry: unavailable });
      assert.match(reopen.result.content[0].text, /^Cannot reopen "svc": Model github-copilot\/claude-opus-5\.5 is unavailable/);
      assert.deepEqual(reopen.previews, []);
    });
  });

  describe("nested and batched launch approval (P1-7, P1-8)", () => {
    /** Fake tmux: `show-options` prints the lead's `@pi-lead-autospawn` from `mode`; a split prints no pane id, so an approved launch fails right there. */
    function withFakeTmux(run: (tmux: { setLeadAutoSpawn: (on: boolean) => void; splits: () => number }) => Promise<void>) {
      return async () => {
        if (!hasTmux()) return;
        const mode = join(root, "lead-autospawn");
        writeFileSync(mode, "");
        const tmux = fakeTmux({ pane: null, script: (LOG_ARGS) => `${LOG_ARGS}\n[ "$1" = show-options ] && cat '${mode}'\nexit 0` });
        try {
          await run({ setLeadAutoSpawn: (on) => writeFileSync(mode, on ? "1\n" : ""), splits: () => tmux.calls().filter((line) => line.startsWith("split-window")).length });
        } finally {
          tmux.restore();
        }
      };
    }
    /** The `subagent` tool on one shared UI that answers each dialog with the next of `keys` (a function runs while the dialog is open and returns the key). */
    function launcher(keys: Array<string | (() => string)> = []) {
      const { api, registeredTools, registeredCommands } = createMockExtensionApi();
      api.getActiveTools = () => ["subagent"];
      (subagentsModule as any).default(api);
      const tool = registeredTools.find((t) => t.name === "subagent");
      const message = registeredTools.find((t) => t.name === "subagent_message");
      const sessionDir = join(root, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const dialogs: string[] = [];
      const ctx = {
        cwd: root, hasUI: true,
        sessionManager: { getSessionFile: () => join(sessionDir, "s.jsonl"), getSessionDir: () => sessionDir, getSessionId: () => "s", getBranch: () => [] },
        ui: {
          notify() {}, setStatus() {}, setWidget() {},
          custom: (factory: Function) => new Promise((done) => {
            const component = factory({ terminal: { rows: 400 }, requestRender() {} }, {}, {}, done);
            dialogs.push(strip(component.render(120)[0]).replace(/─+╮$/, "╮"));
            const key = keys.shift() ?? "\x1b";
            component.handleInput(typeof key === "function" ? key() : key);
            component.dispose();
          }),
        },
      };
      /** Resolves to the tool's error code; an approved launch fails at the pane split (`launched`). */
      const outcome = (run: Promise<any>) => run.then((result: any) => result.details.error, (error: Error) => (/split-window/.test(error.message) ? "launched" : error.message));
      const launch = (name: string) => outcome(tool.execute("call", { agent: "scout", name, task: `Goal: ${name}` }, undefined, undefined, ctx));
      /** subagent_message to a closed child registered in this session. */
      const reopen = (name: string) => outcome(message.execute("call", { name, message: `Goal: ${name} again` }, undefined, undefined, ctx));
      const flock = (args: string) => registeredCommands.find((c: any) => c.name === "flock").handler(args, ctx);
      return { launch, reopen, flock, dialogs, sessionDir };
    }

    it("a child follows the lead's current autospawn switch: asks with it off, skips the dialog with it on, and follows a switch after launch", withFakeTmux(async ({ setLeadAutoSpawn, splits }) => {
      const restore = setEnv({ PI_SUBAGENT_SESSION: join(root, "child.jsonl"), PI_SUBAGENT_LEAD_PANE: "%98", PI_SUBAGENT_AGENT: undefined });
      try {
        // Manual (the lead's default): the child asks in its own pane.
        const manual = launcher(["\x1b"]);
        assert.equal(await manual.launch("look"), "approval required");
        assert.deepEqual(manual.dialogs, ["╭ ◆ APPROVE · Launch look ╮"]);
        // The lead turns autospawn on after this child launched: its next launch skips the dialog.
        setLeadAutoSpawn(true);
        const auto = launcher();
        assert.equal(await auto.launch("look"), "launched");
        assert.deepEqual(auto.dialogs, []);
        assert.equal(splits(), 1);
        // And back off.
        setLeadAutoSpawn(false);
        const off = launcher(["\x1b"]);
        assert.equal(await off.launch("look"), "approval required");
        assert.equal(off.dialogs.length, 1);
      } finally {
        restore();
      }
    }));

    it("the lead's autospawn switch reaches children only through its own pane option", withFakeTmux(async ({ setLeadAutoSpawn }) => {
      // Not a child (no PI_SUBAGENT_SESSION): the lead pane option is ignored; the lead's own switch decides.
      setLeadAutoSpawn(true);
      const lead = launcher(["\x1b"]);
      assert.equal(await lead.launch("look"), "approval required");
      assert.equal(lead.dialogs.length, 1);
    }));

    it("reopening a closed child follows the lead's autospawn switch: asks with it off, opens the pane without a dialog with it on", withFakeTmux(async ({ splits }) => {
      const lead = launcher(["\x1b"]);
      const sessionFile = join(root, "svc.jsonl");
      writeFileSync(sessionFile, JSON.stringify({ type: "session", id: "svc-session" }) + "\n");
      writeSubagentLoadout(sessionFile, { agent: "repo", toolAllowlist: null, model: null, thinking: null, systemPromptMode: null, identity: null, spawnable: null, autoExit: false, cwd: root, agentDir: null });
      registerName(join(lead.sessionDir, "artifacts", "s"), "svc", { sessionFile, sessionId: "svc-session", lastOrder: 1 });
      // Manual (default): the reopen preview asks; Esc opens no pane.
      assert.equal(await lead.reopen("svc"), "approval required");
      assert.deepEqual(lead.dialogs, ["╭ ◆ APPROVE · Reopen svc ╮"]);
      assert.equal(splits(), 0);
      // Autospawn on: no dialog, the pane opens (the fake split prints no pane id, so it fails right after).
      await lead.flock("autospawn on");
      assert.equal(await lead.reopen("svc"), "launched");
      assert.equal(lead.dialogs.length, 1, "no second dialog");
      assert.equal(splits(), 1);
    }));

    it("A2-8: a reopen whose order id can't be saved opens no pane", withFakeTmux(async ({ splits }) => {
      const fs = (await import("node:fs")).default;
      const { syncBuiltinESMExports } = await import("node:module");
      const lead = launcher();
      const sessionFile = join(root, "svc-save.jsonl");
      writeFileSync(sessionFile, JSON.stringify({ type: "session", id: "svc-save" }) + "\n");
      writeSubagentLoadout(sessionFile, { agent: "repo", toolAllowlist: null, model: null, thinking: null, systemPromptMode: null, identity: null, spawnable: null, autoExit: false, cwd: root, agentDir: null });
      registerName(join(lead.sessionDir, "artifacts", "s"), "svc-save", { sessionFile, sessionId: "svc-save", lastOrder: 1 });
      await lead.flock("autospawn on");
      const rename = fs.renameSync;
      (fs as any).renameSync = (from: string, to: string) => {
        if (String(from).includes("subagent-registry.json.tmp")) throw Object.assign(new Error("EROFS"), { code: "EROFS" });
        return rename(from, to);
      };
      syncBuiltinESMExports();
      try {
        assert.match(await lead.reopen("svc-save"), /^Cannot reopen "svc-save": could not save its order id in .* \(EROFS\)\. Retry\.$/);
      } finally {
        (fs as any).renameSync = rename;
        syncBuiltinESMExports();
      }
      assert.equal(splits(), 0, "no pane");
    }));

    it("A2-6 review 3: a reopen saves its new tmux server in the same registry write as its order id", withFakeTmux(async ({ splits }) => {
      const fs = (await import("node:fs")).default;
      const { syncBuiltinESMExports } = await import("node:module");
      const lead = launcher();
      await lead.flock("autospawn on");
      const registryDir = join(lead.sessionDir, "artifacts", "s");
      const sessionFile = join(root, "svc-moved.jsonl");
      writeFileSync(sessionFile, JSON.stringify({ type: "session", id: "svc-moved" }) + "\n");
      writeSubagentLoadout(sessionFile, { agent: "repo", toolAllowlist: null, model: null, thinking: null, systemPromptMode: null, identity: null, spawnable: null, autoExit: false, cwd: root, agentDir: null });
      registerName(registryDir, "svc-moved", { sessionFile, sessionId: "svc-moved", lastOrder: 1, tmuxSocket: "/tmp/old-server" });
      const restore = setEnv({ TMUX: "/tmp/new-server,1,0" });
      // Every registry write after the first fails.
      let writes = 0;
      const rename = fs.renameSync;
      (fs as any).renameSync = (from: string, to: string) => {
        if (String(from).includes("subagent-registry.json.tmp") && writes++ > 0) throw Object.assign(new Error("EIO"), { code: "EIO" });
        return rename(from, to);
      };
      syncBuiltinESMExports();
      try {
        assert.equal(await lead.reopen("svc-moved"), "launched");
      } finally {
        (fs as any).renameSync = rename;
        syncBuiltinESMExports();
        restore();
      }
      assert.equal(splits(), 1);
      assert.deepEqual([readNameRegistry(registryDir)["svc-moved"].lastOrder, readNameRegistry(registryDir)["svc-moved"].tmuxSocket], [2, "/tmp/new-server"]);
    }));

    it("A2-8 review 3: a registry that can't be read is not overwritten by a spawn", withFakeTmux(async ({ splits }) => {
      const fs = (await import("node:fs")).default;
      const { syncBuiltinESMExports } = await import("node:module");
      const lead = launcher();
      await lead.flock("autospawn on");
      const registryDir = join(lead.sessionDir, "artifacts", "s");
      const registryFile = join(registryDir, "subagent-registry.json");
      registerName(registryDir, "kept", { sessionFile: join(root, "kept.jsonl"), sessionId: null, lastOrder: 3 });
      const before = readFileSync(registryFile, "utf8");
      const read = fs.readFileSync;
      (fs as any).readFileSync = (path: any, ...rest: any[]) => {
        if (String(path) === registryFile) throw Object.assign(new Error("EIO"), { code: "EIO" });
        return (read as any)(path, ...rest);
      };
      syncBuiltinESMExports();
      let outcome: string;
      try {
        outcome = await lead.launch("fresh");
      } finally {
        (fs as any).readFileSync = read;
        syncBuiltinESMExports();
      }
      assert.equal(outcome, "registry");
      assert.equal(splits(), 0, "no pane");
      assert.equal(readFileSync(registryFile, "utf8"), before, "the registry is untouched");
    }));

    it("A2-8 review 2: a spawn whose name can't be registered opens no pane; a launch that fails later leaves no name", withFakeTmux(async ({ splits }) => {
      const fs = (await import("node:fs")).default;
      const { syncBuiltinESMExports } = await import("node:module");
      const lead = launcher();
      await lead.flock("autospawn on");
      const rename = fs.renameSync;
      (fs as any).renameSync = (from: string, to: string) => {
        if (String(from).includes("subagent-registry.json.tmp")) throw Object.assign(new Error("EROFS"), { code: "EROFS" });
        return rename(from, to);
      };
      syncBuiltinESMExports();
      try {
        assert.equal(await lead.launch("unsaved"), "registry");
      } finally {
        (fs as any).renameSync = rename;
        syncBuiltinESMExports();
      }
      assert.equal(splits(), 0, "no pane");
      // Registered, then the pane split fails: the name is free again.
      assert.equal(await lead.launch("unsaved"), "launched");
      assert.equal(splits(), 1);
      assert.equal(readNameRegistry(join(lead.sessionDir, "artifacts", "s")).unsaved, undefined);
    }));

    it("A2-8 review: a reopen whose registry entry is gone by the time it gets its id opens no pane (no second wo-1)", withFakeTmux(async ({ splits }) => {
      const registryDir = join(root, "sessions", "artifacts", "s");
      const sessionFile = join(root, "svc-gone.jsonl");
      writeFileSync(sessionFile, JSON.stringify({ type: "session", id: "svc-gone" }) + "\n");
      writeSubagentLoadout(sessionFile, { agent: "repo", toolAllowlist: null, model: null, thinking: null, systemPromptMode: null, identity: null, spawnable: null, autoExit: false, cwd: root, agentDir: null });
      registerName(registryDir, "svc-gone", { sessionFile, sessionId: "svc-gone", lastOrder: 1 });
      // The entry goes while the reopen waits for approval.
      const lead = launcher([() => { writeFileSync(join(registryDir, "subagent-registry.json"), "{}"); return "\r"; }]);
      assert.match(await lead.reopen("svc-gone"), /^Cannot reopen "svc-gone": .*no entry for "svc-gone" in the name registry/);
      assert.equal(splits(), 0, "no pane");
    }));

    it("3 parallel launches show exactly one dialog: Enter launches all 3, Esc launches none", withFakeTmux(async ({ splits }) => {
      const approve = launcher(["\r"]);
      assert.deepEqual(await Promise.all(["a", "b", "c"].map(approve.launch)), ["launched", "launched", "launched"]);
      assert.equal(approve.dialogs.length, 1);
      assert.match(approve.dialogs[0], /^╭ ◆ APPROVE · 3 launches ─+ 1–17 of \d+ ╮$/); // 18 rows less the scroll-key row
      assert.equal(splits(), 3);
      const cancel = launcher(["\x1b"]);
      assert.deepEqual(await Promise.all(["d", "e", "f"].map(cancel.launch)), ["approval required", "approval required", "approval required"]);
      assert.equal(cancel.dialogs.length, 1);
      assert.equal(splits(), 3, "no pane for a cancelled batch");
    }));
  });

  it("/flock goal notes stores a readable notes file on the goal", async () => {
    const { runGoal, goalNotes } = await import("../pi-extension/subagents/goal.ts");
    const { api } = createMockExtensionApi();
    const entries: unknown[] = [];
    api.appendEntry = (customType: string, data: unknown) => entries.push({ type: "custom", customType, data });
    const notices: string[] = [];
    const ctx = { hasUI: false, sessionManager: { getBranch: () => entries }, ui: { notify: (text: string) => notices.push(text) } } as any;
    const notes = join(root, "lead-notes.md");
    writeFileSync(notes, "n");
    await runGoal(api, ctx, "notes", notes);
    assert.match(notices.at(-1)!, /No goal/);
    await runGoal(api, ctx, "set", "ship it");
    await runGoal(api, ctx, "notes", join(root, "missing.md"));
    assert.match(notices.at(-1)!, /Usage: \/flock goal notes/);
    await runGoal(api, ctx, "notes", notes);
    assert.deepEqual((entries.at(-1) as any).data, { objective: "ship it", criteria: [], status: "active", notes });
    assert.deepEqual(goalNotes(ctx), [notes]);
    await runGoal(api, ctx, "show");
    assert.match(notices.at(-1)!, new RegExp(`Notes: ${notes.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}$`));
    await runGoal(api, ctx, "pause");
    assert.deepEqual(goalNotes(ctx), [], "only an active goal adds notes");
  });
});
