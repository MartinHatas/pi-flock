import "./hermetic-env.ts";
import { describe, it, before, after, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { visibleWidth } from "@mariozechner/pi-tui";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import * as paletteModule from "../pi-extension/subagents/palette.ts";

import {
  getNewEntries,
  countSessionEntryLines,
  getSessionId,
  readNameRegistry,
  readSubagentLoadout,
  registerName,
  resolveNameInRegistry,
  nameRegistryPath,
  writeSubagentLoadout,
  loadoutSidecarPath,
  type SubagentLoadout,
  findLastAssistantMessage,
  summarizeSessionStats,
} from "../pi-extension/subagents/session.ts";

import { shellEscape } from "../pi-extension/subagents/tmux.ts";
import {
  advanceStatusState,
  capStatusLines,
  classifyStatus,
  createStatusState,
  forceStatusAfterInterrupt,
  formatStatusAggregate,
  formatTransitionLine,
  observeStatus,
  loadStatusConfig,
  parseStatusConfig,
} from "../pi-extension/subagents/status.ts";
import {
  assistantSnippet,
  createSubagentActivityRecorder,
  getSubagentActivityFile,
  readSubagentActivityFile,
} from "../pi-extension/subagents/activity.ts";
import {
  shouldAutoExitOnAgentEnd,
  findLatestAssistantError,
  runningChildrenCount,
} from "../pi-extension/subagents/subagent-done.ts";
import { approvePane } from "../pi-extension/subagents/approval.ts";
import subagentDoneExtension from "../pi-extension/subagents/subagent-done.ts";
import { __pollForExitTest__ } from "../pi-extension/subagents/tmux.ts";

// --- Helpers ---

function createTestDir(): string {
  return mkdtempSync(join(tmpdir(), "subagents-test-"));
}

function createSessionFile(dir: string, entries: object[]): string {
  const file = join(dir, "test-session.jsonl");
  const content = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
  writeFileSync(file, content);
  return file;
}

function withTempDir(run: (dir: string) => void) {
  const dir = createTestDir();
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function createMockExtensionApi() {
  const registeredTools: Array<any> = [];
  const registeredCommands: Array<any> = [];
  const registeredMessageRenderers: Array<any> = [];
  const sentUserMessages: string[] = [];
  const sentMessages: Array<any> = [];
  return {
    registeredTools,
    registeredCommands,
    registeredMessageRenderers,
    sentUserMessages,
    sentMessages,
    api: {
      on() {},
      registerTool(tool: any) {
        registeredTools.push(tool);
      },
      registerCommand(name: string, command: any) {
        registeredCommands.push({ name, ...command });
      },
      registerMessageRenderer(name: string, renderer: any) {
        registeredMessageRenderers.push({ name, renderer });
      },
      registerShortcut() {},
      sendUserMessage(message: string) {
        sentUserMessages.push(message);
      },
      sendMessage(message: any, options?: any) {
        sentMessages.push({ message, options });
      },
      getAllTools() {
        return [];
      },
      getActiveTools() {
        return [];
      },
      setActiveTools() {},
    } as any,
  };
}

function restoreEnvVar(name: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
}

function withMockedNow<T>(now: number, fn: () => T): T {
  const originalNow = Date.now;
  Date.now = () => now;
  try {
    return fn();
  } finally {
    Date.now = originalNow;
  }
}

function writeAgentFile(
  agentsDir: string,
  name: string,
  frontmatter: string,
  body = "You are a test agent.",
) {
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(join(agentsDir, `${name}.md`), `---\n${frontmatter}\n---\n\n${body}\n`);
}

async function withIsolatedAgentEnv(
  fn: (paths: {
    projectDir: string;
    projectAgentsDir: string;
    globalDir: string;
    globalAgentsDir: string;
  }) => Promise<void> | void,
) {
  const root = createTestDir();
  const previousCwd = process.cwd();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const projectDir = join(root, "project");
  const projectAgentsDir = join(projectDir, ".pi", "agents");
  const globalDir = join(root, "global");
  const globalAgentsDir = join(globalDir, "agents");

  mkdirSync(projectAgentsDir, { recursive: true });
  mkdirSync(globalAgentsDir, { recursive: true });
  process.chdir(projectDir);
  process.env.PI_CODING_AGENT_DIR = globalDir;

  try {
    await fn({ projectDir, projectAgentsDir, globalDir, globalAgentsDir });
  } finally {
    process.chdir(previousCwd);
    restoreEnvVar("PI_CODING_AGENT_DIR", previousAgentDir);
    rmSync(root, { recursive: true, force: true });
  }
}
const SESSION_HEADER = { type: "session", id: "sess-001", version: 3 };
const MODEL_CHANGE = { type: "model_change", id: "mc-001", parentId: null };
const USER_MSG = {
  type: "message",
  id: "user-001",
  parentId: "mc-001",
  message: {
    role: "user",
    content: [{ type: "text", text: "Hello, plan something" }],
  },
};
const ASSISTANT_MSG = {
  type: "message",
  id: "asst-001",
  parentId: "user-001",
  message: {
    role: "assistant",
    content: [{ type: "text", text: "Here is my plan..." }],
  },
};
const ASSISTANT_MSG_2 = {
  type: "message",
  id: "asst-002",
  parentId: "asst-001",
  message: {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "Let me think..." },
      { type: "text", text: "Updated plan with details." },
    ],
  },
};
const TOOL_RESULT = {
  type: "message",
  id: "tool-001",
  parentId: "asst-001",
  message: {
    role: "toolResult",
    toolCallId: "tc-001",
    toolName: "bash",
    content: [{ type: "text", text: "output here" }],
  },
};

// --- Tests ---

describe("session.ts", () => {
  let dir: string;

  before(() => {
    dir = createTestDir();
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  describe("getNewEntries", () => {
    it("returns entries after a given line", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG]);
      const entries = getNewEntries(file, 2);
      assert.equal(entries.length, 2);
      assert.equal(entries[0].id, "user-001");
      assert.equal(entries[1].id, "asst-001");
    });

    it("returns empty array when no new entries", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE]);
      const entries = getNewEntries(file, 2);
      assert.equal(entries.length, 0);
    });

    it("countSessionEntryLines matches getNewEntries(0).length without parsing", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG]);
      assert.equal(countSessionEntryLines(file), getNewEntries(file, 0).length);
      assert.equal(countSessionEntryLines(file), 4);
    });

    it("countSessionEntryLines ignores blank lines and returns 0 for missing files", () => {
      const file = join(dir, "blanks.jsonl");
      writeFileSync(file, JSON.stringify({ type: "session", id: "x" }) + "\n\n\n");
      assert.equal(countSessionEntryLines(file), 1);
      assert.equal(countSessionEntryLines(join(dir, "does-not-exist.jsonl")), 0);
    });
  });

  describe("getSessionId", () => {
    it("reads the header id from a session file", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG]);
      assert.equal(getSessionId(file), "sess-001");
    });

    it("returns null for a file without a session header", () => {
      const file = createSessionFile(dir, [USER_MSG]);
      assert.equal(getSessionId(file), null);
    });
  });

  describe("subagent loadout snapshot", () => {
    const sample: SubagentLoadout = {
      agent: "worker",
      toolAllowlist: "read,write,edit,safe_bash,web_search,subagent,ask_question",
      model: "openrouter/z-ai/glm-5.2",
      thinking: "medium",
      systemPromptMode: "append",
      identity: "You are a worker agent.",
      spawnable: ["scout", "researcher"],
      autoExit: true,
      cwd: "/work/dir",
      agentDir: "/home/u/.pi/agent",
    };

    it("writes the sidecar next to the session file", () => {
      const sf = join(dir, "s1.jsonl");
      writeSubagentLoadout(sf, sample);
      assert.equal(loadoutSidecarPath(sf), sf + ".loadout.json");
      assert.ok(existsSync(sf + ".loadout.json"));
    });

    it("round-trips the full loadout", () => {
      const sf = join(dir, "s2.jsonl");
      writeSubagentLoadout(sf, sample);
      assert.deepEqual(readSubagentLoadout(sf), sample);
    });

    it("returns null when the sidecar is absent", () => {
      assert.equal(readSubagentLoadout(join(dir, "missing.jsonl")), null);
    });

    it("returns null when the sidecar is corrupt", () => {
      const sf = join(dir, "s3.jsonl");
      writeFileSync(sf + ".loadout.json", "not json{", "utf8");
      assert.equal(readSubagentLoadout(sf), null);
    });
  });

  describe("subagent name registry", () => {
    it("registers and resolves a name to its session file", () => {
      const adir = join(dir, "art-1");
      registerName(adir, "worker", { sessionFile: "/s/worker.jsonl", sessionId: "id-worker" });
      const entry = resolveNameInRegistry(adir, "worker");
      assert.deepEqual(entry, { sessionFile: "/s/worker.jsonl", sessionId: "id-worker" });
      assert.ok(existsSync(nameRegistryPath(adir)));
    });

    it("accumulates multiple names and overwrites on re-register", () => {
      const adir = join(dir, "art-2");
      registerName(adir, "scout", { sessionFile: "/s/scout.jsonl", sessionId: "id-scout" });
      registerName(adir, "scout-2", { sessionFile: "/s/scout2.jsonl", sessionId: "id-scout2" });
      const reg = readNameRegistry(adir);
      assert.deepEqual(Object.keys(reg).sort(), ["scout", "scout-2"]);
      // Overwrite scout with a new session file.
      registerName(adir, "scout", { sessionFile: "/s/scout-new.jsonl", sessionId: "id-scout-new" });
      assert.equal(resolveNameInRegistry(adir, "scout")!.sessionFile, "/s/scout-new.jsonl");
    });

    it("returns null for unknown names and {} for a missing/corrupt registry", () => {
      const adir = join(dir, "art-3");
      assert.equal(resolveNameInRegistry(adir, "nope"), null);
      assert.deepEqual(readNameRegistry(adir), {});
      mkdirSync(adir, { recursive: true });
      writeFileSync(nameRegistryPath(adir), "not json{", "utf8");
      assert.deepEqual(readNameRegistry(adir), {});
    });
  });

  describe("findLastAssistantMessage", () => {
    it("finds last assistant text", () => {
      const entries = [USER_MSG, ASSISTANT_MSG, ASSISTANT_MSG_2] as any[];
      const text = findLastAssistantMessage(entries);
      assert.equal(text, "Updated plan with details.");
    });

    it("skips thinking blocks, gets text only", () => {
      const entries = [ASSISTANT_MSG_2] as any[];
      const text = findLastAssistantMessage(entries);
      assert.equal(text, "Updated plan with details.");
    });

    it("skips tool results", () => {
      const entries = [ASSISTANT_MSG, TOOL_RESULT] as any[];
      const text = findLastAssistantMessage(entries);
      assert.equal(text, "Here is my plan...");
    });

    it("returns null when no assistant messages", () => {
      const entries = [USER_MSG] as any[];
      assert.equal(findLastAssistantMessage(entries), null);
    });

    it("returns null for empty array", () => {
      assert.equal(findLastAssistantMessage([]), null);
    });

    it("skips empty assistant messages and returns real content above", () => {
      const realMsg = {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Real summary content." }],
        },
      };
      const emptyMsg = {
        type: "message",
        message: {
          role: "assistant",
          content: [],
        },
      };
      const entries = [realMsg, emptyMsg] as any[];
      assert.equal(findLastAssistantMessage(entries), "Real summary content.");
    });

    it("surfaces errorMessage when last assistant ended with stopReason=error and no text", () => {
      // Reproduces the overload-exhaustion case: an earlier turn looked
      // normal, then the provider went 529 and auto-retry gave up. Without
      // the errorMessage fallback we'd return the stale earlier summary and
      // the orchestrator would believe the subagent completed.
      const earlierGood = {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Investigating the bug..." }],
        },
      };
      const overloadError = {
        type: "message",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "Anthropic 529 Overloaded after 3 retries",
        },
      };
      const entries = [earlierGood, overloadError] as any[];
      assert.equal(
        findLastAssistantMessage(entries),
        "Subagent error: Anthropic 529 Overloaded after 3 retries",
      );
    });

    it("prefers text content even when an error stopReason is set", () => {
      // If the model produced text before the error (rare but possible), we
      // prefer the actual content over the synthetic error fallback.
      const msg = {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Here is partial output." }],
          stopReason: "error",
          errorMessage: "stream interrupted",
        },
      };
      assert.equal(findLastAssistantMessage([msg] as any[]), "Here is partial output.");
    });

    it("does not invent a summary for a stop=error message with no errorMessage", () => {
      const msg = {
        type: "message",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
        },
      };
      assert.equal(findLastAssistantMessage([msg] as any[]), null);
    });
  });

  describe("summarizeSessionStats", () => {
    const asstWithUsage = (id: string, opts: {
      model?: string;
      tools?: string[];
      usage?: Record<string, unknown>;
    }) => ({
      type: "message",
      id,
      parentId: "user-001",
      message: {
        role: "assistant",
        ...(opts.model ? { model: opts.model } : {}),
        content: [
          { type: "text", text: "ok" },
          ...(opts.tools ?? []).map((name, i) => ({ type: "toolCall", name, id: `${id}-tc${i}` })),
        ],
        ...(opts.usage ? { usage: opts.usage } : {}),
      },
    });

    it("aggregates tokens/cost cumulatively and tracks last context size", () => {
      const file = createSessionFile(dir, [
        SESSION_HEADER,
        { type: "model_change", id: "mc-001", parentId: null, modelId: "claude-sonnet-4-6" },
        USER_MSG,
        asstWithUsage("a1", {
          tools: ["read", "grep"],
          usage: { input: 100, output: 50, cacheRead: 1000, cacheWrite: 200, totalTokens: 1350, cost: { total: 0.01 } },
        }),
        asstWithUsage("a2", {
          tools: ["write"],
          usage: { input: 30, output: 70, cacheRead: 2000, cacheWrite: 0, totalTokens: 3500, cost: { total: 0.02 } },
        }),
      ]);
      const stats = summarizeSessionStats(file)!;
      assert.equal(stats.model, "claude-sonnet-4-6");
      assert.equal(stats.toolCount, 3);
      assert.equal(stats.inputTokens, 130);
      assert.equal(stats.outputTokens, 120);
      assert.equal(stats.cacheReadTokens, 3000);
      assert.equal(stats.cacheWriteTokens, 200);
      // contextTokens is the LAST assistant turn's totalTokens, not the sum.
      assert.equal(stats.contextTokens, 3500);
      assert.ok(Math.abs(stats.cost - 0.03) < 1e-9);
    });

    it("prefers per-message model over model_change", () => {
      const file = createSessionFile(dir, [
        SESSION_HEADER,
        { type: "model_change", id: "mc-001", parentId: null, modelId: "claude-haiku-4-5" },
        asstWithUsage("a1", { model: "claude-sonnet-4-6", usage: { totalTokens: 10, cost: { total: 0 } } }),
      ]);
      assert.equal(summarizeSessionStats(file)!.model, "claude-sonnet-4-6");
    });

    it("handles missing usage gracefully", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, USER_MSG, ASSISTANT_MSG]);
      const stats = summarizeSessionStats(file)!;
      assert.equal(stats.toolCount, 0);
      assert.equal(stats.inputTokens, 0);
      assert.equal(stats.cost, 0);
      assert.equal(stats.contextTokens, 0);
    });

    it("returns null for an unreadable file", () => {
      assert.equal(summarizeSessionStats(join(dir, "does-not-exist.jsonl")), null);
    });
  });
});

describe("status.ts", () => {
  it("parses strict config objects", () => {
    const disabled = parseStatusConfig({ status: { enabled: false } });

    assert.deepEqual(disabled, {
      enabled: false,
      lineLimit: 4,
    });
  });

  it("loads a valid config file", () => {
    const examplePath = fileURLToPath(new URL("../config.json.example", import.meta.url));
    const config = loadStatusConfig(examplePath);

    assert.deepEqual(config, {
      enabled: true,
      lineLimit: 4,
    });
  });

  it("loads the shared example when local config is absent", () => {
    withTempDir((dir) => {
      const examplePath = join(dir, "config.json.example");
      writeFileSync(
        examplePath,
        JSON.stringify({ status: { enabled: true } }, null, 2) + "\n",
      );

      const config = loadStatusConfig(join(dir, "config.json"), examplePath);

      assert.deepEqual(config, {
        enabled: true,
        lineLimit: 4,
      });
    });
  });

  it("fails fast for invalid config shapes", () => {
    assert.throws(
      () => parseStatusConfig({ status: { enabled: "false" } }),
      /status\.enabled must be a boolean/,
    );
    assert.throws(
      () => parseStatusConfig({ status: { enabled: true, defaultCadenceSeconds: 60 } }),
      /status has unsupported key\(s\): defaultCadenceSeconds/,
    );
  });

  it("reports when neither local nor shared config exists", () => {
    withTempDir((dir) => {
      assert.throws(
        () => loadStatusConfig(join(dir, "config.json"), join(dir, "config.json.example")),
        /Missing subagent status config\. Expected .*config\.json.*or.*config\.json\.example/,
      );
    });
  });

  it("reports invalid JSON from the shared example path", () => {
    withTempDir((dir) => {
      const examplePath = join(dir, "config.json.example");
      writeFileSync(examplePath, "{\n");

      assert.throws(
        () => loadStatusConfig(join(dir, "config.json"), examplePath),
        /Invalid JSON in subagent config .*config\.json\.example/,
      );
    });
  });

  it("fails on invalid local config instead of falling back to the shared example", () => {
    withTempDir((dir) => {
      const configPath = join(dir, "config.json");
      const examplePath = join(dir, "config.json.example");
      writeFileSync(configPath, "{\n");
      writeFileSync(
        examplePath,
        JSON.stringify({ status: { enabled: true } }, null, 2) + "\n",
      );

      assert.throws(
        () => loadStatusConfig(configPath, examplePath),
        /Invalid JSON in subagent config .*config\.json/,
      );
    });
  });

  it("keeps a missing snapshot as starting until the fixed watchdog threshold", () => {
    let state = createStatusState({ startTimeMs: 0 });
    state = observeStatus(state, { snapshot: "missing" }, 1_000);

    assert.equal(classifyStatus(state, 60_999).kind, "starting");
    const stalled = classifyStatus(state, 61_000);
    assert.equal(stalled.kind, "stalled");
    assert.equal(stalled.statusLabel, null);
  });

  it("classifies active snapshots without aging into stalled", () => {
    let state = createStatusState({ startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
      latestEvent: "tool_execution_start",
    }, 5_000);

    const snapshot = classifyStatus(state, 240_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(snapshot.activityLabel, "bash");
    assert.equal(snapshot.activeDurationText, "3m");
  });

  it("classifies waiting snapshots as healthy idle without becoming stalled", () => {
    let state = createStatusState({ startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 10_000,
      sequence: 1,
      phase: "waiting",
      waitingSince: 10_000,
      latestEvent: "agent_end",
    }, 10_000);

    const snapshot = classifyStatus(state, 240_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.waitingDurationText, "3m");
  });

  it("detects stalled transitions and recovery", () => {
    let state = createStatusState({ startTimeMs: 0 });
    state = observeStatus(state, { snapshot: "missing" }, 1_000);

    let advanced = advanceStatusState(state, 95_000);
    assert.equal(advanced.transition, "stalled");
    assert.equal(advanced.snapshot.kind, "stalled");

    state = observeStatus(advanced.nextState, {
      snapshot: "present",
      updatedAt: 96_000,
      sequence: 1,
      phase: "waiting",
      waitingSince: 96_000,
      latestEvent: "agent_end",
    }, 96_000);
    advanced = advanceStatusState(state, 97_000);
    assert.equal(advanced.transition, "recovered");
    assert.equal(advanced.snapshot.kind, "waiting");
  });

  it("keeps the last healthy kind during transient snapshot loss", () => {
    let state = createStatusState({ startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "streaming",
      activeSince: 5_000,
    }, 5_000);
    state = advanceStatusState(state, 6_000).nextState;
    state = observeStatus(state, { snapshot: "missing" }, 10_000);

    const snapshot = classifyStatus(state, 20_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(snapshot.statusLabel, null);
  });

  it("forces an active state to waiting after interrupt", () => {
    const now = 20_000;
    let state = createStatusState({ startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 5_000);

    assert.equal(classifyStatus(state, now).kind, "active");

    const forced = forceStatusAfterInterrupt(state, now);
    const snapshot = classifyStatus(forced, now);

    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.activityLabel, "interrupted");
    assert.equal(snapshot.waitingDurationText, "0s");
    assert.equal(forced.activeNow, false);
  });

  it("orders same-millisecond snapshots by sequence", () => {
    let state = createStatusState({ startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 10_000,
      sequence: 2,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 10_000,
      activityLabel: "bash",
    }, 10_000);

    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 10_000,
      sequence: 3,
      phase: "waiting",
      waitingSince: 10_000,
      latestEvent: "agent_end",
    }, 10_001);

    const snapshot = classifyStatus(state, 11_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.latestEvent, "agent_end");
  });

  it("recovers from a transient snapshot read failure with the same valid snapshot", () => {
    let state = createStatusState({ startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 2,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 5_000);
    state = observeStatus(state, { snapshot: "missing" }, 10_000);
    assert.equal(classifyStatus(state, 10_000).statusLabel, null);

    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 2,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 11_000);

    const snapshot = classifyStatus(state, 11_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(snapshot.statusLabel, null);
  });

  it("ignores stale and exact old snapshots after interrupt and accepts newer snapshots", () => {
    let state = createStatusState({ startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 5_000);
    state = forceStatusAfterInterrupt(state, 20_000);

    const stale = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 21_000);
    let snapshot = classifyStatus(stale, 21_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.activityLabel, "interrupted");

    const sameTimestamp = observeStatus(stale, {
      snapshot: "present",
      updatedAt: 20_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 20_000,
      activityLabel: "bash",
    }, 22_000);
    snapshot = classifyStatus(sameTimestamp, 22_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.activityLabel, "interrupted");

    const resumed = observeStatus(sameTimestamp, {
      snapshot: "present",
      sequence: 2,
      updatedAt: 25_000,
      phase: "active",
      active: true,
      activeScope: "streaming",
      activeSince: 25_000,
      activityLabel: "streaming",
    }, 25_000);
    snapshot = classifyStatus(resumed, 25_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(resumed.activeScope, "streaming");
  });

  it("normalizes and truncates long newline-heavy names", () => {
    const longName = `Worker\n\n${"very-long-name-".repeat(12)}`;
    const stalledState = observeStatus(
      createStatusState({ startTimeMs: 0 }),
      { snapshot: "missing" },
      1_000,
    );
    const activeState = observeStatus(
      createStatusState({ startTimeMs: 0 }),
      {
        snapshot: "present",
        updatedAt: 299_000,
        sequence: 1,
        phase: "active",
        active: true,
        activeScope: "tool",
        activeSince: 299_000,
        activityLabel: "write",
      },
      299_000,
    );
    const line = formatTransitionLine(longName, classifyStatus(stalledState, 240_000), "stalled");
    const recovered = formatTransitionLine(longName, classifyStatus(activeState, 300_000), "recovered");

    assert.doesNotMatch(line, /\n/);
    assert.doesNotMatch(recovered, /\n/);
    assert.ok(line.length <= 120, `expected bounded line length, got ${line.length}`);
    assert.ok(recovered.length <= 120, `expected bounded line length, got ${recovered.length}`);
  });

  it("caps visible status lines and reports overflow consistently", () => {
    const activeState = observeStatus(
      createStatusState({ startTimeMs: 0 }),
      {
        snapshot: "present",
        updatedAt: 419_000,
        sequence: 1,
        phase: "active",
        active: true,
        activeScope: "tool",
        activeSince: 419_000,
        activityLabel: "bash",
      },
      419_000,
    );
    const stalledLine = "Worker running 5m, stalled.";
    const recoveredLine = formatTransitionLine("Worker", classifyStatus(activeState, 420_000), "recovered");
    const lines = [stalledLine, recoveredLine, "Scout running 2m.", "Reviewer running 4m.", "Planner running 6m."];
    const capped = capStatusLines(lines, 3);
    const aggregate = formatStatusAggregate(lines, 3);

    assert.equal(recoveredLine, "Worker running 7m, recovered; active (bash 1s).");
    assert.deepEqual(capped.visibleLines, [stalledLine, recoveredLine, "Scout running 2m."]);
    assert.equal(capped.overflow, 2);
    assert.match(aggregate, /^Subagent status:/);
    assert.match(aggregate, /\+2 more running\./);
    assert.doesNotMatch(aggregate, /\/tmp|\.jsonl/);
  });
});

describe("subagent discovery", () => {
  const testApi = (subagentsModule as any).__test__;

  it("loads explicit interactive flag from frontmatter", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "interactive-true-test-agent",
        [
          "name: interactive-true-test-agent",
          "model: anthropic/test-interactive-true",
          "interactive: true",
        ].join("\n"),
      );
      writeAgentFile(
        projectAgentsDir,
        "interactive-false-test-agent",
        [
          "name: interactive-false-test-agent",
          "model: anthropic/test-interactive-false",
          "interactive: false",
        ].join("\n"),
      );

      const loadedTrue = testApi.loadAgentDefaults("interactive-true-test-agent");
      assert.equal(loadedTrue?.interactive, true);

      const loadedFalse = testApi.loadAgentDefaults("interactive-false-test-agent");
      assert.equal(loadedFalse?.interactive, false);
    });
  });

  it("leaves interactive undefined when not set in frontmatter", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "interactive-unset-test-agent",
        [
          "name: interactive-unset-test-agent",
          "model: anthropic/test-interactive-unset",
        ].join("\n"),
      );

      const loaded = testApi.loadAgentDefaults("interactive-unset-test-agent");
      assert.equal(loaded?.interactive, undefined);
    });
  });

  it("resolveEffectiveInteractive defaults to the inverse of auto-exit", () => {
    // Autonomous agents (auto-exit: true) are NOT interactive — parent gets stall pings.
    assert.equal(
      testApi.resolveEffectiveInteractive({ autoExit: true }),
      false,
    );
    // Agents without auto-exit ARE interactive — parent does not receive status transition pings.
    assert.equal(
      testApi.resolveEffectiveInteractive({ autoExit: false }),
      true,
    );
    assert.equal(
      testApi.resolveEffectiveInteractive({}),
      true,
    );
    // Bare spawn with no agent defs is interactive by default.
    assert.equal(
      testApi.resolveEffectiveInteractive(null),
      true,
    );
  });

  it("resolveEffectiveInteractive honors explicit frontmatter over the auto-exit default", () => {
    // Autonomous agent that still wants to be treated as interactive.
    assert.equal(
      testApi.resolveEffectiveInteractive({ autoExit: true, interactive: true }),
      true,
    );
    // Non-auto-exit agent that opts back into stall pings.
    assert.equal(
      testApi.resolveEffectiveInteractive({ interactive: false }),
      false,
    );
  });

  it("bundled helper profiles all resolve as non-interactive (auto-exit)", () => {
    for (const name of ["delegate", "evidence-auditor", "oracle", "researcher", "reviewer", "scout", "worker"]) {
      const defs = testApi.loadAgentDefaults(name);
      assert.ok(defs, `expected bundled agent ${name} to be discoverable`);
      assert.equal(
        testApi.resolveEffectiveInteractive(defs),
        false,
        `${name} should resolve as non-interactive (autonomous, auto-exit)`,
      );
    }
  });

  it("worker is granted the spawning toolset restricted to scout and researcher", () => {
    const worker = testApi.loadAgentDefaults("worker");
    assert.ok(worker, "expected bundled worker to be discoverable");
    assert.deepEqual(worker.subagentAgents, ["scout", "researcher"]);

    const allowlist = testApi.buildSubagentToolAllowlist(worker.tools, { grantSpawning: true });
    assert.ok(allowlist, "expected an allowlist");
    const tools = new Set(allowlist!.split(","));
    for (const t of ["subagent", "subagent_message", "subagents_list"]) {
      assert.ok(tools.has(t), `expected spawning tool ${t} in worker allowlist`);
    }
    assert.ok(tools.has("bash"), "expected worker to keep bash");
  });

  it("bundled profiles other than worker are not granted spawning tools", () => {
    for (const name of ["delegate", "evidence-auditor", "ops", "oracle", "repo", "researcher", "reviewer", "scout"]) {
      const defs = testApi.loadAgentDefaults(name);
      assert.ok(defs, `expected bundled agent ${name} to be discoverable`);
      assert.equal(defs.subagentAgents, undefined, `${name} should not declare subagent_agents`);
    }
  });

  it("every bundled profile parses with a description, its model and only allowed tools", async () => {
    const allowedTools = new Set([
      "read", "write", "edit", "bash", "grep", "find", "ls", "safe_bash", "web_search", "web_fetch",
    ]);
    const expected: Record<string, { model?: string; thinking?: string; tools?: string; autoExit: boolean }> = {
      repo: { model: "github-copilot/claude-opus-5.5", thinking: "high", autoExit: false },
      ops: { model: "github-copilot/claude-opus-5.5", thinking: "high", autoExit: false },
      worker: { model: "openai-codex/gpt-6.2-sol", thinking: "high", tools: "read, grep, find, ls, bash, edit, write", autoExit: true },
      delegate: { tools: "read, grep, find, ls, bash, edit, write", autoExit: true },
      scout: { model: "github-copilot/claude-haiku-4.5", thinking: "low", tools: "read, grep, find, ls, safe_bash", autoExit: true },
      researcher: { model: "github-copilot/claude-sonnet-5.5", thinking: "medium", tools: "read, web_search, web_fetch", autoExit: true },
      "evidence-auditor": { model: "openai-codex/gpt-6.2-sol", thinking: "high", tools: "read, web_search, web_fetch", autoExit: true },
      reviewer: { model: "openai-codex/gpt-6.2-sol", thinking: "high", tools: "read, grep, find, ls, safe_bash", autoExit: true },
      oracle: { model: "openai-codex/gpt-6.2-sol", thinking: "high", tools: "read, grep, find, ls, safe_bash", autoExit: true },
    };
    await withIsolatedAgentEnv(() => {
      const listed = testApi.discoverAgentDefinitions();
      assert.deepEqual(listed.map((a: any) => a.name).sort(), Object.keys(expected).sort());
      assert.equal(listed.length, 9);
      for (const agent of listed) {
        const want = expected[agent.name];
        assert.equal(agent.source, "package", `${agent.name} source`);
        assert.ok(agent.description?.trim(), `${agent.name} needs a description`);
        assert.equal(agent.model, want.model, `${agent.name} model`);
        assert.equal(agent.thinking, want.thinking, `${agent.name} thinking`);
        assert.equal(agent.tools, want.tools, `${agent.name} tools`);
        assert.equal(agent.autoExit, want.autoExit, `${agent.name} auto-exit`);
        assert.equal(agent.systemPromptMode, "append", `${agent.name} system-prompt`);
        assert.ok(agent.body?.trim(), `${agent.name} needs a body`);
        for (const tool of (agent.tools ?? "").split(",").map((t: string) => t.trim()).filter(Boolean)) {
          assert.ok(allowedTools.has(tool), `${agent.name} lists unknown tool ${tool}`);
        }
        if (agent.name === "ops") {
          for (const rule of [/Never print secret material/, /set -x/, /MFA\/SSO push/, /Draft MR\/PR/, /explicitly says so/, /dry-run, plan or diff/, /## Reporting/]) {
            assert.match(agent.body, rule, `ops rule ${rule}`);
          }
        } else if (agent.name !== "repo") {
          assert.match(agent.body, /pi-subagents.*MIT.*https:\/\/github\.com\/nicobailon\/pi-subagents/, `${agent.name} credit`);
          assert.doesNotMatch(agent.body, /contact_supervisor|intercom|watchdog_diff|progress\.md|context\.md|plan\.md|acceptanceRole|defaultContext/, `${agent.name} leftover pi-subagents mechanics`);
        }
      }
    });
  });

  it("getToolExtensionPath maps custom tools and skips built-ins", async () => {
    assert.equal(testApi.getToolExtensionPath("read"), undefined);
    assert.equal(testApi.getToolExtensionPath("bash"), undefined);
    await withIsolatedAgentEnv(({ globalDir }) => {
      assert.equal(testApi.getToolExtensionPath("web_search"), undefined);
      const webSearch = join(globalDir, "extensions", "web-search", "index.ts");
      mkdirSync(join(globalDir, "extensions", "web-search"), { recursive: true });
      writeFileSync(webSearch, "");
      assert.equal(testApi.getToolExtensionPath("web_search"), webSearch);
    });
    assert.ok(testApi.getToolExtensionPath("safe_bash")?.endsWith("tools/safe-bash.ts"));
    // Spawning tools are registered by this extension itself.
    assert.ok(testApi.getToolExtensionPath("subagent")?.endsWith("index.ts"));
  });

  it("ignores the removed session-mode field", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "invalid-mode-test-agent",
        [
          "name: invalid-mode-test-agent",
          "model: anthropic/test-invalid",
          "session-mode: fork",
        ].join("\n"),
      );

      const loaded = testApi.loadAgentDefaults("invalid-mode-test-agent");
      assert.ok(loaded, "expected agent to load");
      assert.equal(loaded.sessionMode, undefined);
    });
  });

  it("loads a profile that still sets the removed cli field, ignoring it", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(projectAgentsDir, "legacy-cli-agent", ["name: legacy-cli-agent", "cli: claude"].join("\n"));
      const loaded = testApi.loadAgentDefaults("legacy-cli-agent");
      assert.ok(loaded, "expected agent to load");
      assert.equal(loaded.cli, undefined);
    });
  });

  it("buildSubagentToolAllowlist preserves requested tools and adds child control tools", () => {
    assert.equal(
      testApi.buildSubagentToolAllowlist("read,bash,web_search"),
      "read,bash,web_search,ask_question",
    );
  });

  it("buildSubagentToolAllowlist returns null without an explicit tool restriction", () => {
    assert.equal(testApi.buildSubagentToolAllowlist(undefined), null);
    assert.equal(testApi.buildSubagentToolAllowlist(""), null);
  });

  it("applySandboxToParts replays model, identity, and default-deny tool restriction", () => {
    withTempDir((d) => {
      const parts: string[] = [];
      testApi.applySandboxToParts(
        parts,
        {
          agent: "worker",
          toolAllowlist: "read,write,safe_bash",
          model: "openrouter/z-ai/glm-5.2",
          thinking: "medium",
          systemPromptMode: "append",
          identity: "You are a worker.",
          spawnable: ["scout"],
          autoExit: true,
          cwd: null,
          agentDir: null,
        },
        { artifactDir: d, name: "worker" },
      );
      const joined = parts.join(" ");
      // Model with thinking suffix.
      assert.ok(joined.includes("--model"), "expected --model");
      assert.ok(joined.includes("openrouter/z-ai/glm-5.2:medium"), "expected model:thinking");
      // Identity written to a file and appended.
      assert.ok(joined.includes("--append-system-prompt"), "expected --append-system-prompt");
      // Default-deny restriction.
      assert.ok(parts.includes("--no-extensions"), "expected --no-extensions");
      const toolsIdx = parts.indexOf("--tools");
      assert.ok(toolsIdx >= 0, "expected --tools");
      // The value is shell-escaped (single-quoted) before joining.
      assert.ok(
        parts[toolsIdx + 1].includes("read,write,safe_bash"),
        "expected the tool allowlist as the --tools value",
      );
    });
  });

  it("applySandboxToParts omits restriction flags when the loadout was unrestricted", () => {
    withTempDir((d) => {
      const parts: string[] = [];
      testApi.applySandboxToParts(
        parts,
        {
          agent: null,
          toolAllowlist: null,
          model: null,
          thinking: null,
          systemPromptMode: null,
          identity: null,
          spawnable: null,
          autoExit: false,
          cwd: null,
          agentDir: null,
        },
        { artifactDir: d, name: "bare" },
      );
      assert.deepEqual(parts, []);
    });
  });

  it("buildPiPromptArgs inserts separator before skills", () => {
    assert.deepEqual(
      testApi.buildPiPromptArgs({ effectiveSkills: "review,lint", taskArg: "@artifact.md" }),
      ["", "/skill:review", "/skill:lint", "@artifact.md"],
    );
  });

  it("buildPiPromptArgs omits separator without skills", () => {
    assert.deepEqual(
      testApi.buildPiPromptArgs({ effectiveSkills: undefined, taskArg: "@artifact.md" }),
      ["@artifact.md"],
    );
  });

  it("lists visible agents from discovery", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "visible-discovery-test-agent",
        [
          "name: visible-discovery-test-agent",
          "description: Visible test agent",
          "model: anthropic/test-visible",
        ].join("\n"),
      );

      const { api, registeredTools } = createMockExtensionApi();
      (subagentsModule as any).default(api);

      const tool = registeredTools.find((tool) => tool.name === "subagents_list");
      assert.ok(tool, "expected subagents_list to be registered");

      const result = await tool.execute();
      const agents = result.details?.agents ?? [];

      assert.ok(agents.some((agent: any) => agent.name === "visible-discovery-test-agent"));
      assert.match(result.content[0].text, /visible-discovery-test-agent/);
    });
  });

  it("hides disable-model-invocation agents from listings but keeps direct loading", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "hidden-discovery-test-agent",
        [
          "name: hidden-discovery-test-agent",
          "description: Hidden test agent",
          "model: anthropic/test-hidden",
          "disable-model-invocation: true",
        ].join("\n"),
        "You are the hidden agent.",
      );

      const { api, registeredTools } = createMockExtensionApi();
      (subagentsModule as any).default(api);

      const tool = registeredTools.find((tool) => tool.name === "subagents_list");
      assert.ok(tool, "expected subagents_list to be registered");

      const result = await tool.execute();
      const agents = result.details?.agents ?? [];

      assert.equal(agents.some((agent: any) => agent.name === "hidden-discovery-test-agent"), false);
      assert.doesNotMatch(result.content[0].text, /hidden-discovery-test-agent/);

      const loaded = testApi.loadAgentDefaults("hidden-discovery-test-agent");
      assert.ok(loaded, "expected hidden agent to remain directly loadable");
      assert.equal(loaded.model, "anthropic/test-hidden");
      assert.equal(loaded.body, "You are the hidden agent.");
      assert.equal(loaded.disableModelInvocation, true);
    });
  });

  it("lets a hidden project agent shadow a visible global agent", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir, globalAgentsDir }) => {
      writeAgentFile(
        globalAgentsDir,
        "shadowed-discovery-test-agent",
        [
          "name: shadowed-discovery-test-agent",
          "description: Global visible agent",
          "model: anthropic/test-global",
        ].join("\n"),
        "You are the global visible agent.",
      );
      writeAgentFile(
        projectAgentsDir,
        "shadowed-discovery-test-agent",
        [
          "name: shadowed-discovery-test-agent",
          "description: Project hidden agent",
          "model: anthropic/test-project",
          "disable-model-invocation: true",
        ].join("\n"),
        "You are the project hidden agent.",
      );

      const { api, registeredTools } = createMockExtensionApi();
      (subagentsModule as any).default(api);

      const tool = registeredTools.find((tool) => tool.name === "subagents_list");
      assert.ok(tool, "expected subagents_list to be registered");

      const result = await tool.execute();
      const agents = result.details?.agents ?? [];

      assert.equal(agents.some((agent: any) => agent.name === "shadowed-discovery-test-agent"), false);
      assert.doesNotMatch(result.content[0].text, /shadowed-discovery-test-agent/);

      const loaded = testApi.loadAgentDefaults("shadowed-discovery-test-agent");
      assert.ok(loaded, "expected project override to remain directly loadable");
      assert.equal(loaded.model, "anthropic/test-project");
      assert.equal(loaded.body, "You are the project hidden agent.");
      assert.equal(loaded.disableModelInvocation, true);
    });
  });
});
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
    function setupSubagentExtension(sessionFile: string) {
      const saved = {
        session: process.env.PI_SUBAGENT_SESSION,
        name: process.env.PI_SUBAGENT_NAME,
        agent: process.env.PI_SUBAGENT_AGENT,
        autoExit: process.env.PI_SUBAGENT_AUTO_EXIT,
      };
      process.env.PI_SUBAGENT_SESSION = sessionFile;
      process.env.PI_SUBAGENT_NAME = "scout-2";
      process.env.PI_SUBAGENT_AGENT = "scout";
      process.env.PI_SUBAGENT_AUTO_EXIT = "1";
      const mock = createMockExtensionApi();
      subagentDoneExtension(mock.api);
      const restore = () => {
        restoreEnvVar("PI_SUBAGENT_SESSION", saved.session);
        restoreEnvVar("PI_SUBAGENT_NAME", saved.name);
        restoreEnvVar("PI_SUBAGENT_AGENT", saved.agent);
        restoreEnvVar("PI_SUBAGENT_AUTO_EXIT", saved.autoExit);
      };
      return { mock, restore };
    }

    it("registers ask_question (and no caller_ping) with a single freeform question param", () => {
      const dir = createTestDir();
      const { mock, restore } = setupSubagentExtension(join(dir, "s.jsonl"));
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
      const { mock, restore } = setupSubagentExtension(sessionFile);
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
    function setupCapturingExtension(sessionFile: string) {
      const handlers = new Map<string, Array<(...args: any[]) => void>>();
      const tools: any[] = [];
      const api = {
        on(event: string, handler: (...args: any[]) => void) {
          if (!handlers.has(event)) handlers.set(event, []);
          handlers.get(event)!.push(handler);
        },
        registerTool(t: any) { tools.push(t); },
        registerCommand() {}, registerMessageRenderer() {}, registerShortcut() {},
        sendUserMessage() {}, sendMessage() {}, getAllTools() { return []; },
      } as any;
      const saved = {
        session: process.env.PI_SUBAGENT_SESSION,
        name: process.env.PI_SUBAGENT_NAME,
        agent: process.env.PI_SUBAGENT_AGENT,
        autoExit: process.env.PI_SUBAGENT_AUTO_EXIT,
      };
      process.env.PI_SUBAGENT_SESSION = sessionFile;
      process.env.PI_SUBAGENT_NAME = "scout-2";
      process.env.PI_SUBAGENT_AGENT = "scout";
      process.env.PI_SUBAGENT_AUTO_EXIT = "1";
      subagentDoneExtension(api);
      const emit = (event: string, ...args: any[]) =>
        (handlers.get(event) ?? []).forEach((h) => h(...args));
      const restore = () => {
        restoreEnvVar("PI_SUBAGENT_SESSION", saved.session);
        restoreEnvVar("PI_SUBAGENT_NAME", saved.name);
        restoreEnvVar("PI_SUBAGENT_AGENT", saved.agent);
        restoreEnvVar("PI_SUBAGENT_AUTO_EXIT", saved.autoExit);
      };
      const ask = async () => {
        const tool = tools.find((t) => t.name === "ask_question");
        await tool.execute("c1", { question: "v1 or v2?" }, undefined, undefined, { shutdown() {} });
      };
      return { emit, ask, restore };
    }

    it("exits (does not park) when the reply arrives mid-run via input", async () => {
      const dir = createTestDir();
      const { emit, ask, restore } = setupCapturingExtension(join(dir, "s.jsonl"));
      try {
        emit("agent_start");
        await ask(); // sets awaitingAnswer mid-run
        // Reply arrives MID-RUN as a steer: input fires, no new agent_start.
        emit("input");
        let shutdown = false;
        emit("agent_end", { messages: [] }, { shutdown() { shutdown = true; } });
        assert.equal(shutdown, true, "reply consumed mid-run → agent_end should exit, not park");
      } finally {
        restore();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("parks as waiting at agent_end while the reply is still pending (no input yet)", async () => {
      const dir = createTestDir();
      const { emit, ask, restore } = setupCapturingExtension(join(dir, "s.jsonl"));
      try {
        emit("agent_start");
        await ask();
        // No input yet — the orchestrator has not replied.
        let shutdown = false;
        emit("agent_end", { messages: [] }, { shutdown() { shutdown = true; } });
        assert.equal(shutdown, false, "pending question with no reply must park, not exit");
      } finally {
        restore();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("exits when the reply arrives as a new turn (agent_start also clears the flag)", async () => {
      const dir = createTestDir();
      const { emit, ask, restore } = setupCapturingExtension(join(dir, "s.jsonl"));
      try {
        emit("agent_start");
        await ask();
        let shutdown1 = false;
        emit("agent_end", { messages: [] }, { shutdown() { shutdown1 = true; } });
        assert.equal(shutdown1, false, "parks while waiting");
        // Reply arrives as a fresh turn after the subagent had parked.
        emit("input");
        emit("agent_start");
        let shutdown2 = false;
        emit("agent_end", { messages: [] }, { shutdown() { shutdown2 = true; } });
        assert.equal(shutdown2, true, "after the reply turn, agent_end should exit");
      } finally {
        restore();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("tmux.ts interpretExitSidecar", () => {
  const { interpretExitSidecar } = __pollForExitTest__;

  it("no longer decodes ping payloads (ask_question keeps the session open instead)", () => {
    // ask_question writes a `.ask` signal, not a `.exit` ping sidecar, so an
    // unknown `type: "ping"` payload now falls through to a clean done.
    assert.deepEqual(
      interpretExitSidecar({ type: "ping", name: "Worker", message: "need help" }),
      { reason: "done", exitCode: 0 },
    );
  });

  it("decodes done payloads", () => {
    assert.deepEqual(interpretExitSidecar({ type: "done" }), {
      reason: "done",
      exitCode: 0,
    });
  });

  it("decodes error payloads and propagates the message with a non-zero exit code", () => {
    assert.deepEqual(
      interpretExitSidecar({
        type: "error",
        errorMessage: "Anthropic 529 Overloaded after 3 retries",
        stopReason: "error",
      }),
      {
        reason: "error",
        exitCode: 1,
        errorMessage: "Anthropic 529 Overloaded after 3 retries",
      },
    );
  });

  it("falls back to a placeholder when error payload has no errorMessage", () => {
    const result = interpretExitSidecar({ type: "error" });
    assert.equal(result.reason, "error");
    assert.equal(result.exitCode, 1);
    assert.match(result.errorMessage ?? "", /no errorMessage/);
  });

  it("treats unknown payload shapes as done", () => {
    assert.deepEqual(interpretExitSidecar({}), { reason: "done", exitCode: 0 });
    assert.deepEqual(interpretExitSidecar(null), { reason: "done", exitCode: 0 });
  });
});
describe("commands", () => {
  it("/flock spawn emits a spawn tool call for a known agent", async () => {
    const { api, registeredCommands, sentUserMessages } = createMockExtensionApi();

    api.getActiveTools = () => ["subagent"];
    (subagentsModule as any).default(api);

    const flock = registeredCommands.find((command) => command.name === "flock");
    assert.ok(flock, "expected /flock to be registered");

    await flock.handler("spawn scout map the auth code", {
      ui: { notify() {} },
      sessionManager: { getBranch: () => [] },
    });

    assert.equal(sentUserMessages.length, 1);
    assert.match(sentUserMessages[0], /agent: "scout"/);
    assert.match(sentUserMessages[0], /map the auth code/);
  });

  it("registers only /flock: no /iterate, /plan, /orchestrate, /subagent, /goal or /progress", () => {
    const { api, registeredCommands } = createMockExtensionApi();
    api.on = () => {};
    (subagentsModule as any).default(api);
    assert.deepEqual(registeredCommands.map((c) => c.name), ["flock"]);
    const child = createMockExtensionApi();
    const saved = process.env.PI_SUBAGENT_SESSION;
    process.env.PI_SUBAGENT_SESSION = "/tmp/child.jsonl";
    try {
      (subagentsModule as any).default(child.api);
      assert.deepEqual(child.registeredCommands.map((c) => c.name), []);
      subagentDoneExtension({ ...child.api, events: { on() {}, emit() {} } } as any);
      assert.deepEqual(child.registeredCommands.map((c) => c.name), ["flock"]);
    } finally {
      restoreEnvVar("PI_SUBAGENT_SESSION", saved);
    }
  });
});

describe("tool registration", () => {
  it("always resumes subagents as autonomous (auto-exit, non-interactive tracking)", () => {
    const testApi = (subagentsModule as any).__test__;

    assert.deepEqual(testApi.resolveResumeLaunchBehavior(), {
      autoExit: true,
      interactive: false,
    });
  });


  it("rejects a top-level spawn with no agent", async () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const subagentTool = registeredTools.find((tool) => tool.name === "subagent");
    assert.ok(subagentTool, "expected subagent tool to be registered");

    const result = await subagentTool.execute("call-1", { name: "x", task: "do it" });
    assert.equal(result.details?.error, "agent required");
    assert.match(result.content[0].text, /specify which agent/i);
  });

  it("rejects a top-level spawn naming an unknown agent", async () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const subagentTool = registeredTools.find((tool) => tool.name === "subagent");
    assert.ok(subagentTool, "expected subagent tool to be registered");

    const result = await subagentTool.execute("call-1", {
      name: "x",
      task: "do it",
      agent: "wizard",
    });
    assert.equal(result.details?.error, "unknown agent");
    assert.match(result.content[0].text, /not a known agent/i);
  });

  it("exposes a debloated schema: agent+task required, name/model/cwd/intent/worktree/repo/context_files optional, no override knobs", () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    const subagentTool = registeredTools.find((tool) => tool.name === "subagent");
    assert.ok(subagentTool, "expected subagent tool to be registered");

    const props = subagentTool.parameters.properties;
    assert.deepEqual(
      Object.keys(props).sort(),
      ["agent", "context_files", "cwd", "intent", "model", "name", "repo", "task", "worktree"],
      "only agent/task/name/model/cwd/intent/worktree/repo/context_files should remain",
    );
    assert.deepEqual(
      [...(subagentTool.parameters.required ?? [])].sort(),
      ["agent", "task"],
      "agent and task must be required",
    );
    // `name` is optional; it is the child's handle, not the profile.
    assert.match(props.name.description, /handle/i);
    // The removed override knobs must be gone.
    for (const gone of ["tools", "skills", "systemPrompt", "fork", "interactive", "resumeSessionId"]) {
      assert.equal(props[gone], undefined, `expected ${gone} param to be removed`);
    }
  });

  it("renders partial subagent tool-call args without throwing", () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    const subagentTool = registeredTools.find((tool) => tool.name === "subagent");
    assert.ok(subagentTool, "expected subagent tool to be registered");

    const theme = {
      fg(_color: string, text: string) {
        return text;
      },
      bold(text: string) {
        return text;
      },
    };
    const rendered = subagentTool.renderCall({}, theme);
    const output = rendered.render(80).join("\n");

    assert.match(output, /\(unnamed\)/);
  });

  it("registers subagent_message with name + message both required (name-only addressing)", () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    const messageTool = registeredTools.find((tool) => tool.name === "subagent_message");
    assert.ok(messageTool, "expected subagent_message tool to be registered");

    const props = messageTool.parameters.properties;
    assert.deepEqual(
      Object.keys(props).sort(),
      ["kind", "message", "name", "re"],
      "name/message plus the v2 kind/re (sessionId dropped)",
    );
    assert.deepEqual(props.kind.anyOf.map((option: any) => option.const), ["order", "answer", "info", "cancel"]);
    assert.ok(messageTool.promptGuidelines.some((line: string) => /`info`.*no report/.test(line)));
    assert.equal(props.message.type, "string");
    assert.equal(props.name.type, "string");
    assert.deepEqual(
      messageTool.parameters.required?.slice().sort(),
      ["message", "name"],
      "name and message should both be required",
    );
    assert.equal(props.sessionId, undefined, "sessionId should be removed");
    assert.equal(props.autoExit, undefined, "autoExit knob should be removed");
  });

  it("no longer registers subagent_interrupt or subagent_resume", () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const names = registeredTools.map((tool) => tool.name);
    assert.equal(names.includes("subagent_interrupt"), false);
    assert.equal(names.includes("subagent_resume"), false);
  });
});

describe("subagent activity snapshots", () => {
  function validActivity(overrides: Record<string, unknown> = {}) {
    return {
      version: 1,
      runningChildId: "child-1",
      createdAt: 1_000,
      updatedAt: 1_000,
      sequence: 1,
      latestEvent: "session_start",
      phase: "starting",
      agentActive: false,
      turnActive: false,
      providerActive: false,
      toolActive: false,
      ...overrides,
    };
  }

  it("keeps a throttled, one-line snippet of the latest assistant text", () => {
    withTempDir((dir) => {
      const activityFile = getSubagentActivityFile(dir, "child-t");
      let currentNow = 1_000;
      const recorder = createSubagentActivityRecorder({ runningChildId: "child-t", activityFile, now: () => currentNow });
      const msg = (text: string) => ({ role: "assistant", content: [{ type: "text", text: "old block" }, { type: "toolCall" }, { type: "text", text }] });
      const read = () => { const r = readSubagentActivityFile(activityFile, "child-t"); assert.ok(r.ok); return r.activity; };
      recorder.sessionStart();
      recorder.messageUpdate("text_delta", msg("Looking at\nthe \x1b[31mwidget\x1b[0m code"));
      recorder.agentEndWaiting(); // flush
      assert.equal(read().lastText, "the widget code");
      currentNow = 1_500;
      recorder.messageUpdate("text_delta", msg("too soon"));
      recorder.turnStart(); // immediate flush, snippet throttled
      assert.equal(read().lastText, "the widget code");
      currentNow = 1_600;
      recorder.agentEndWaiting(); // turn end always captures the final text
      assert.equal(read().lastText, "too soon");
    });
  });

  it("tail-truncates assistant snippets to 120 chars and ignores non-text messages", () => {
    const long = assistantSnippet({ content: [{ type: "text", text: "x".repeat(300) + "END" }] });
    assert.equal(long?.length, 120);
    assert.ok(long?.startsWith("…") && long.endsWith("END"));
    assert.equal(assistantSnippet({ content: [{ type: "thinking", thinking: "hmm" }] }), undefined);
    assert.equal(assistantSnippet(undefined), undefined);
  });

  it("writes and validates activity files by running child id", () => {
    withTempDir((dir) => {
      const activityFile = getSubagentActivityFile(dir, "child-1");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-1",
        activityFile,
        now: () => 1_000,
      });

      recorder.sessionStart();
      recorder.toolExecutionStart("tool-1", "bash");

      const read = readSubagentActivityFile(activityFile, "child-1");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "active");
      assert.equal(read.activity.activeScope, "tool");
      assert.equal(read.activity.toolName, "bash");

      assert.deepEqual(readSubagentActivityFile(activityFile, "other-child"), {
        ok: false,
        reason: "wrong-id",
      });
    });
  });

  it("records waiting and final done states", () => {
    withTempDir((dir) => {
      let currentNow = 2_000;
      const activityFile = getSubagentActivityFile(dir, "child-2");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-2",
        activityFile,
        now: () => currentNow,
      });

      recorder.sessionStart();
      currentNow = 3_000;
      recorder.agentEndWaiting();
      let read = readSubagentActivityFile(activityFile, "child-2");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "waiting");
      assert.equal(read.activity.waitingSince, 3_000);

      currentNow = 4_000;
      recorder.agentEndDone();
      read = readSubagentActivityFile(activityFile, "child-2");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "done");
      assert.equal(read.activity.agentActive, false);
    });
  });

  it("rejects malformed activity fields used by classification and rendering", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, "subagent-activity"), { recursive: true });
      const cases = [
        { activeSince: "bad" },
        { waitingSince: "bad" },
        { activeScope: "database" },
        { latestEvent: "unknown" },
        { runningChildId: 42 },
        { toolActive: "yes" },
        { toolName: "bad\nname" },
      ];

      for (const [index, overrides] of cases.entries()) {
        const activityFile = getSubagentActivityFile(dir, `child-${index}`);
        const activity = validActivity({ runningChildId: `child-${index}`, ...overrides });
        writeFileSync(activityFile, `${JSON.stringify(activity)}\n`);

        const read = readSubagentActivityFile(activityFile, `child-${index}`);
        assert.equal(read.ok, false);
        assert.equal((read as { ok: false; reason: string }).reason, "invalid");
      }
    });
  });

  it("does not let tool_result resurrect finished tool activity", () => {
    withTempDir((dir) => {
      let currentNow = 1_000;
      const activityFile = getSubagentActivityFile(dir, "child-3");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-3",
        activityFile,
        now: () => currentNow,
      });

      recorder.sessionStart();
      recorder.agentStart();
      recorder.turnStart(1);
      currentNow = 2_000;
      recorder.toolExecutionStart("tool-1", "bash");
      currentNow = 3_000;
      recorder.toolExecutionEnd("tool-1", "bash");
      currentNow = 4_000;
      recorder.toolResult("tool-1", "bash");

      const read = readSubagentActivityFile(activityFile, "child-3");
      assert.ok(read.ok);
      assert.equal(read.activity.toolActive, false);
      assert.equal(read.activity.activeScope, "turn");
    });
  });

  it("does not mark reload shutdown as the final done snapshot", () => {
    withTempDir((dir) => {
      const activityFile = getSubagentActivityFile(dir, "child-4");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-4",
        activityFile,
        now: () => 1_000,
      });

      recorder.sessionStart();
      recorder.sessionShutdown("reload");

      const read = readSubagentActivityFile(activityFile, "child-4");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "starting");
      assert.equal(read.activity.latestEvent, "session_start");
    });
  });

  it("cancels pending throttled writes on reload shutdown", async () => {
    const dir = createTestDir();
    try {
      await new Promise<void>((resolve) => {
        let currentNow = 1_000;
        const activityFile = getSubagentActivityFile(dir, "child-5");
        const recorder = createSubagentActivityRecorder({
          runningChildId: "child-5",
          activityFile,
          now: () => currentNow,
        });

        recorder.sessionStart();
        currentNow = 1_100;
        recorder.messageUpdate("delta");
        recorder.sessionShutdown("reload");

        setTimeout(() => {
          const read = readSubagentActivityFile(activityFile, "child-5");
          assert.ok(read.ok);
          assert.equal(read.activity.phase, "starting");
          assert.equal(read.activity.latestEvent, "session_start");
          resolve();
        }, 650);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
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
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    let dir = "";
    let inbox = "";
    beforeEach(() => {
      runningMap.clear();
      dir = testApi.canonicalDir(mkdtempSync(join(tmpdir(), "pi-occupied-")));
      const sessionFile = join(dir, "y.jsonl");
      inbox = `${sessionFile}.inbox`;
      runningMap.set("y1", makeRunning({ id: "y1", name: "svc-y", persistent: true, cwd: dir, sessionFile }));
    });
    after(() => runningMap.clear());
    const inboxLines = () => existsSync(inbox) ? readFileSync(inbox, "utf8").trim().split("\n") : [];

    for (const name of ["svc-y", undefined]) {
      it(`reuses the running child when name is ${name ?? "omitted"}`, () => {
        const result = testApi.handleOccupiedSpawn({ name, task: "do x" }, runningMap.get("y1"), dir);
        assert.ok(result.content[0].text.startsWith(`Reused running child "svc-y" in ${dir}; no new pane.`));
        assert.equal(result.details.status, "steered");
        assert.equal(result.details.reused, true);
        assert.deepEqual(inboxLines(), [JSON.stringify({ v: 2, id: "wo-1", kind: "order", text: "do x" })]);
      });
    }

    it("refuses a spawn with a different name and delivers nothing", () => {
      const result = testApi.handleOccupiedSpawn({ name: "svc-x", task: "do x" }, runningMap.get("y1"), dir);
      assert.equal(
        result.content[0].text,
        `Directory ${dir} already has running child "svc-y". Send the order to it with subagent_message({ name: "svc-y" }), or spawn with a distinct intent (new worktree) or worktree: true.`,
      );
      assert.deepEqual(result.details, { error: "occupied", existing: "svc-y" });
      assert.deepEqual(inboxLines(), []);
    });

    it("refuses to reopen a closed child into a cwd held by another and delivers nothing", () => {
      const result = testApi.occupiedReopenError("svc-x", dir);
      assert.equal(result.content[0].text, `Cannot reopen "svc-x": ${dir} is in use by running child "svc-y". Message "svc-y" instead, or close it first.`);
      assert.deepEqual(result.details, { error: "occupied", existing: "svc-y" });
      assert.equal(testApi.occupiedReopenError("svc-x", join(dir, "elsewhere")), undefined);
      assert.deepEqual(inboxLines(), []);
    });

    it("still steers a running child by exact name", () => {
      const result = testApi.handleSubagentSteer({ name: "svc-y", message: "go" });
      assert.deepEqual(result.details, { id: "y1", name: "svc-y", status: "steered", messageId: "wo-1", kind: "order" });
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
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    runningMap.clear();

    try {
      runningMap.set("a1", makeRunning({ id: "a1", name: "Worker", surface: "a1", sessionFile: "a1.jsonl" }));
      runningMap.set("b2", makeRunning({ id: "b2", name: "Worker", surface: "b2", sessionFile: "b2.jsonl" }));
      runningMap.set("c3", makeRunning({ id: "c3", name: "Scout", surface: "c3", sessionFile: "c3.jsonl" }));

      const byName = testApi.resolveRunningByName("Scout");
      assert.equal(byName.running.id, "c3");

      const ambiguous = testApi.resolveRunningByName("Worker");
      assert.match(ambiguous.error, /Ambiguous subagent name/);

      const missing = testApi.resolveRunningByName("Ghost");
      assert.match(missing.error, /No running subagent named "Ghost"/);
    } finally {
      runningMap.clear();
    }
  });

  it("uniqueRunningName suffixes defaulted names that collide with running subagents", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    runningMap.clear();

    try {
      // No collision: base name is returned untouched.
      assert.equal(testApi.uniqueRunningName("worker"), "worker");

      runningMap.set("a1", makeRunning({ id: "a1", name: "worker", surface: "a1" }));
      assert.equal(testApi.uniqueRunningName("worker"), "worker-2");

      runningMap.set("b2", makeRunning({ id: "b2", name: "worker-2", surface: "b2" }));
      assert.equal(testApi.uniqueRunningName("worker"), "worker-3");

      // A distinct base is unaffected by the worker collisions.
      assert.equal(testApi.uniqueRunningName("scout"), "scout");
    } finally {
      runningMap.clear();
    }
  });

  it("uniqueRunningName also avoids names already taken in the persistent registry", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    const reserved = testApi.reservedNames as Set<string>;
    runningMap.clear();
    reserved.clear();

    try {
      // A finished subagent's name lives in the registry even though nothing is
      // running — a fresh default must skip it so names stay unique session-wide.
      const registryNames = new Set(["worker", "worker-2"]);
      assert.equal(testApi.uniqueRunningName("worker", registryNames), "worker-3");
      // A name not in the registry (or running/reserved) is unaffected.
      assert.equal(testApi.uniqueRunningName("scout", registryNames), "scout");
      // An empty registry behaves like before.
      assert.equal(testApi.uniqueRunningName("worker", new Set()), "worker");
    } finally {
      runningMap.clear();
      reserved.clear();
    }
  });

  it("uniqueRunningName also avoids names reserved by in-flight parallel spawns", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    const reserved = testApi.reservedNames as Set<string>;
    runningMap.clear();
    reserved.clear();

    try {
      // Simulate the first parallel spawn reserving its default name before it
      // has registered in runningSubagents.
      reserved.add(testApi.uniqueRunningName("scout")); // "scout"
      // The second spawn, running concurrently, must not reuse it.
      assert.equal(testApi.uniqueRunningName("scout"), "scout-2");
      reserved.add("scout-2");
      assert.equal(testApi.uniqueRunningName("scout"), "scout-3");
    } finally {
      runningMap.clear();
      reserved.clear();
    }
  });

  it("steers a running subagent by typing into its pane (newlines flattened)", () => {
    const testApi = (subagentsModule as any).__test__;
    let sentSurface = "";
    let sentText = "";
    const running = makeRunning();

    const result = testApi.steerSubagent(running, "do this\nthen that", (surface: string, text: string) => {
      sentSurface = surface;
      sentText = text;
    });

    assert.deepEqual(result, { ok: true });
    assert.equal(sentSurface, "pane-1");
    assert.equal(sentText, "do this then that");
  });

  it("returns an explicit error when steering delivery fails", () => {
    const testApi = (subagentsModule as any).__test__;
    const running = makeRunning();

    const result = testApi.steerSubagent(running, "hi", () => {
      throw new Error("mux write failed");
    });

    assert.match(result.error, /Failed to deliver message/);
  });

  it("delivers a steer message and forces local status waiting", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    let sentSurface = "";
    let sentText = "";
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
      runningMap.set("a1", makeRunning({ statusState: activeState }));

      const result = withMockedNow(20_000, () =>
        testApi.handleSubagentSteer({ name: "Worker", message: "keep going" }, (surface: string, text: string) => {
          sentSurface = surface;
          sentText = text;
        }),
      );

      assert.equal(sentSurface, "pane-1");
      assert.equal(sentText, "keep going");
      assert.match(result.content[0].text, /^Order wo-1 queued for "Worker"\./);
      assert.deepEqual(result.details, { id: "a1", name: "Worker", status: "steered", messageId: "wo-1", kind: "order" });
      const snapshot = classifyStatus(runningMap.get("a1").statusState, 20_000);
      assert.equal(snapshot.kind, "waiting");
      assert.equal(runningMap.has("a1"), true);
    } finally {
      runningMap.clear();
    }
  });

  it("requires a message when steering", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    runningMap.clear();
    try {
      runningMap.set("a1", makeRunning());
      const result = testApi.handleSubagentSteer({ name: "Worker", message: "  " }, () => {});
      assert.match(result.content[0].text, /`message` is required/);
    } finally {
      runningMap.clear();
    }
  });

  it("leaves status unchanged when steering delivery fails in the tool path", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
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
      runningMap.set("a1", makeRunning({ statusState: activeState }));

      const result = withMockedNow(20_000, () =>
        testApi.handleSubagentSteer({ name: "Worker", message: "go" }, () => {
          throw new Error("mux write failed");
        }),
      );

      assert.match(result.content[0].text, /Failed to deliver message/);
      assert.equal(classifyStatus(runningMap.get("a1").statusState, 20_000).kind, "active");
    } finally {
      runningMap.clear();
    }
  });

  it("formats exit code 130 as an ordinary failure", () => {
    const testApi = (subagentsModule as any).__test__;
    const presentation = testApi.resolveResultPresentation(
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
    const testApi = (subagentsModule as any).__test__;
    const presentation = testApi.resolveResultPresentation(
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
    const testApi = (subagentsModule as any).__test__;
    for (const exit of [result, { ...result, exitCode: 1, errorMessage: "tmux pane closed" }]) {
      const note = testApi.userClosedNote({ name: "repo", persistent: true }, exit);
      assert.equal(note.options.triggerTurn, false);
      assert.equal(note.message.customType, "subagent_result");
      assert.equal(note.message.content, 'Sub-agent "repo" closed by the user');
      assert.equal(note.message.details.closed, true);
      assert.doesNotMatch(JSON.stringify(note), /Last report again/);
    }
  });

  it("keeps waking the orchestrator for auto-exit children and persistent failures", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.equal(testApi.userClosedNote({ name: "w", persistent: false }, result), undefined);
    assert.equal(testApi.userClosedNote({ name: "repo", persistent: true }, { ...result, exitCode: 1, errorMessage: "529 Overloaded" }), undefined);
    assert.equal(testApi.userClosedNote({ name: "repo", persistent: true }, { ...result, exitCode: 1, error: "boom" }), undefined);
  });

  describe("one completion handler for spawn, reopen and reconnect", () => {
    const testApi = (subagentsModule as any).__test__;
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
          const final = testApi.completionMessage(child, exit);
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
        const final = testApi.completionMessage(child, result);
        assert.equal(final.message.content, 'Sub-agent "repo" closed by the user');
        assert.equal(final.options.triggerTurn, false);
      });
    });
  });

  it("reports undrained inbox messages once on close and keeps them in an undelivered file", async () => {
    const testApi = (subagentsModule as any).__test__;
    const dir = mkdtempSync(join(tmpdir(), "pi-undelivered-"));
    const sessionFile = join(dir, "repo.jsonl");
    writeFileSync(`${sessionFile}.inbox.taken.7.1`, '{"v":2,"text":"first"}\n');
    writeFileSync(`${sessionFile}.inbox`, `${JSON.stringify({ v: 2, text: "x".repeat(600) })}\n\n`);
    const quiet = testApi.userClosedNote({ name: "repo", persistent: true }, result);
    const note = testApi.closeNote({ name: "repo", agent: "repo", sessionFile, persistent: true }, quiet, 42);
    assert.equal(note.message.customType, "subagent_undelivered");
    assert.deepEqual(note.options, { triggerTurn: true, deliverAs: "steer" });
    assert.match(note.message.content, /^Sub-agent "repo" closed by the user with open work\.\n\n2 undelivered message\(s\):/);
    assert.match(note.message.content, /1\. first\n\n2\. x{500}…\n/);
    assert.doesNotMatch(note.message.content, /x{501}/);
    assert.match(note.message.content, /subagent_message/);
    assert.deepEqual(readdirSync(dir), ["repo.jsonl.inbox.undelivered-42"]);
    assert.equal(readFileSync(join(dir, "repo.jsonl.inbox.undelivered-42"), "utf8").split("\n").filter(Boolean).length, 2);
    // Moved away: a second watcher end reports only the quiet note.
    assert.equal(testApi.closeNote({ name: "repo", sessionFile, persistent: true }, quiet), quiet);

    const { api, registeredMessageRenderers } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const { renderer } = registeredMessageRenderers.find((entry) => entry.name === "subagent_undelivered");
    (await import("@mariozechner/pi-coding-agent")).initTheme();
    const collapsed = renderer(note.message, { expanded: false }, theme).render(100).join("\n");
    assert.match(collapsed, /closed with 2 undelivered message\(s\)/);
    assert.match(collapsed, /first/);
    assert.doesNotMatch(collapsed, /x{50}/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps the quiet closed note when the inbox is empty", () => {
    const testApi = (subagentsModule as any).__test__;
    const dir = mkdtempSync(join(tmpdir(), "pi-undelivered-"));
    const sessionFile = join(dir, "repo.jsonl");
    writeFileSync(`${sessionFile}.inbox`, "\n");
    const quiet = testApi.userClosedNote({ name: "repo", persistent: true }, result);
    assert.equal(testApi.closeNote({ name: "repo", sessionFile, persistent: true }, quiet), quiet);
    assert.ok(existsSync(`${sessionFile}.inbox`));
    assert.equal(testApi.userClosedNote({ name: "repo", persistent: true }, result).options.triggerTurn, false);
    rmSync(dir, { recursive: true, force: true });
  });

  it("renders a closed note without a summary", () => {
    const { api, registeredMessageRenderers } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const { renderer } = registeredMessageRenderers.find((entry) => entry.name === "subagent_result");
    const note = (subagentsModule as any).__test__.userClosedNote({ name: "repo", persistent: true }, result);
    const text = renderer(note.message, { expanded: true }, theme).render(100).join("\n");
    assert.match(text, /closed by the user/);
    assert.doesNotMatch(text, /✗|failed/);
  });

  it("presents a closed pane as a pane close, not a provider error", () => {
    const testApi = (subagentsModule as any).__test__;
    const presentation = testApi.resolveResultPresentation({ ...result, exitCode: 1, errorMessage: "tmux pane closed" }, "Worker");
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
    const testApi = (subagentsModule as any).__test__;
    const closed: string[] = [];
    await assert.rejects(
      testApi.closeOrphanOnThrow(async (track: (s: string) => string) => {
        track("%42");
        throw new Error("send failed");
      }, (surface: string) => closed.push(surface)),
      /send failed/,
    );
    assert.deepEqual(closed, ["%42"]);

    assert.equal(await testApi.closeOrphanOnThrow(async (track: (s: string) => string) => track("%43"), (s: string) => closed.push(s)), "%43");
    await assert.rejects(testApi.closeOrphanOnThrow(async () => { throw new Error("before pane"); }, (s: string) => closed.push(s)));
    assert.deepEqual(closed, ["%42"]);
  });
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

describe("subagent startup delay", () => {
  it("defaults to 500ms when no env var is set", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.getShellReadyDelayMs, "function");

    const original = process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
    delete process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
    try {
      assert.equal(testApi.getShellReadyDelayMs(), 500);
    } finally {
      if (original == null) delete process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
      else process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = original;
    }
  });

  it("uses PI_SUBAGENT_SHELL_READY_DELAY_MS when it is set", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.getShellReadyDelayMs, "function");

    const original = process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
    process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = "2500";
    try {
      assert.equal(testApi.getShellReadyDelayMs(), 2500);
    } finally {
      if (original == null) delete process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
      else process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = original;
    }
  });
});
describe("subagents widget rendering", () => {
  it("keeps repo rows to one line: no checkout path, no repo profile name", () => {
    const lines = subagentsModule.__test__.renderFlockPanelLines([{
      id: "repo-1", name: "orders", task: "", agent: "repo", cwd: "/tmp/repos/orders",
      surface: "%36", startTime: Date.now(), sessionFile: "orders.jsonl", interactive: true,
      statusState: createStatusState({ startTimeMs: Date.now() }),
    }], 120);
    assert.doesNotMatch(lines[1], /\/tmp\/repos\/orders/);
    assert.doesNotMatch(lines[1], /\(repo\)/);
  });

  it("keeps every rendered line within a very narrow width", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.renderFlockPanelLines, "function");

    const originalNow = Date.now;
    Date.now = () => 1_000_000;
    try {
      const lines = testApi.renderFlockPanelLines([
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
      const lines = subagentsModule.__test__.renderFlockPanelLines([child(1, now, activeTool(now)), child(2, now)], 40);
      const plain = lines.map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, ""));
      assert.match(plain[0], /1 active · 1 starting/);
      assert.match(plain[1], /⠋ 00:30  child-number-1/);
      assert.match(plain[2], /↳ active · bash 5s/);
      assert.ok(lines.every((line: string) => visibleWidth(line) === 40));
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
        const seven = subagentsModule.__test__.renderFlockPanelLines(Array.from({ length: 7 }, (_, i) => child(i, now, activeTool(now))), width);
        assert.equal(seven.length, 7 + 2);
        const many = Array.from({ length: 30 }, (_, i) => child(i, now, activeTool(now)));
        many[29] = { ...child(29, now), statusState: { ...createStatusState({ startTimeMs: 0 }), firstObservationAtMs: 0 } };
        const lines = subagentsModule.__test__.renderFlockPanelLines(many, width);
        assert.equal(lines.length, 12 + 2);
        assert.ok(lines.every((line: string) => visibleWidth(line) <= width), `width ${width}`);
        const plain = lines.map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, ""));
        if (width < 60) continue;
        assert.match(plain[1], /✗ 00:30  child-number-29/, "stalled child stays visible");
        assert.match(plain[12], /\+19 more · 19 active/);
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
      const phases = new Map([["s1", "done"], ["s3", "question"], ["s4", "review"]]);
      const at = (t: number) => { Date.now = () => t; return subagentsModule.__test__.renderFlockPanelLines(agents, 80, phases).map((l: string) => l.replace(/\x1b\[[0-9;]*m/g, "")); };
      const plain = at(now);
      assert.match(plain[0], /1 active · 1 asking · 1 review · 2 ready to close/);
      assert.match(plain[1], /child-number-2 .* active · bash 5s/);
      assert.match(plain[2], /\? .*child-number-3 .* asking/);
      assert.match(plain[3], /● .*child-number-4 .* review/);
      assert.match(plain[4], /^│   ↳ reported · \/flock → Enter to review its pane +│$/);
      assert.match(plain[5], /✓ .*child-number-1 .* ready to close · \/flock → c to close │/);
      // Too wide for one line at 80 columns: the status moves to its own line.
      assert.match(plain[6], /✓ .*child-number-5 \(worker\) +│$/);
      assert.match(plain[7], /^│   ↳ ready to close · merged · \/flock → c to close +│$/);
      // No question for the user: the report is the most urgent next step.
      assert.match(plain[8], /^╰ ● child-number-4 reported · \/flock then Enter ─+╯$/);
      const raw = (t: number) => { Date.now = () => t; return subagentsModule.__test__.renderFlockPanelLines(agents, 80, phases); };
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
      const hint = (agents: any[], phases: Map<string, string>) => subagentsModule.__test__.renderFlockPanelLines(agents, 80, phases).map((l: string) => l.replace(/\x1b\[[0-9;]*m/g, "")).at(-1);
      const stalled = { ...child(3, now), statusState: { ...createStatusState({ startTimeMs: 0 }), firstObservationAtMs: 0 } };
      assert.match(hint([child(1, now), child(2, now)], new Map([["s1", "done"], ["s2", "failed"]])), /^╰ ✗ child-number-2 failed · \/flock then p ─+╯$/);
      assert.match(hint([child(1, now), stalled], new Map([["s1", "done"]])), /^╰ ✗ child-number-3 is stalled · \/flock then p ─+╯$/);
      assert.match(hint([child(1, now), child(2, now)], new Map([["s1", "review"], ["s2", "failed"]])), /^╰ ● child-number-1 reported · \/flock then Enter ─+╯$/);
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
      const at = (i: number, phase: string) => ({ ...child(i, now), surface: `%${i}`, orders: new Map([[`wo-${i}`, "accepted"]]) , phase });
      const agents = [at(1, "question"), at(2, "failed"), at(3, "done"), at(4, "interrupted"), at(5, "review")];
      const phases = new Map(agents.map((a) => [a.surface, a.phase]));
      const lines: string[] = subagentsModule.__test__.renderFlockPanelLines(agents, 140, phases);
      const expect = { 1: ["question", "?", "asking"], 2: ["failed", "✗", "failed"], 3: ["done", "✓", "ready to close"], 4: ["interrupted", "Ⅱ", "interrupted"], 5: ["review", "●", "review"] } as const;
      for (const [i, [phase, glyph, label]] of Object.entries(expect)) {
        const row = lines.find((line) => line.includes(`child-number-${i}`))!;
        const color = PALETTE[phase].ansi;
        assert.ok(row.includes(`${color}${glyph}\x1b[0m`), `${phase} glyph`);
        assert.ok(row.includes(`${color} ${label}`), `${phase} label`);
        assert.ok(row.includes(`${color}wo-${i}\x1b[0m`), `${phase} order tag`);
        assert.ok(row.includes(`\x1b[1m\x1b[38;5;`) && row.includes(`◆${i} child-number-${i}\x1b[0m`), "bold badge-coloured name");
        assert.ok(lines[0].includes(`${color}1 ${label === "asking" ? "asking" : label}`), `${phase} header count`);
      }
    } finally {
      Date.now = originalNow;
      restoreEnvVar("PI_FLOCK_REDUCED_MOTION", saved);
    }
  });

  it("shows the latest assistant text inline when it fits, else as the detail line, unless a tool runs", () => {
    const now = 1_200_000;
    const originalNow = Date.now;
    Date.now = () => now;
    try {
      const talking = { ...child(1, now), activity: { toolActive: false, lastText: "Rebasing on main now" } };
      const tooling = { ...child(2, now, activeTool(now)), activity: { toolActive: true, lastText: "hidden while bash runs" } };
      const plain = (width: number) => subagentsModule.__test__.renderFlockPanelLines([talking, tooling], width, new Map())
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
    const { sortWidgetRows } = subagentsModule.__test__;
    const rows = ["ready", "active", "stalled", "waiting"].map((state) => ({ state }));
    assert.deepEqual(sortWidgetRows(rows, false).map((r: any) => r.state), ["active", "stalled", "waiting", "ready"]);
    assert.deepEqual(sortWidgetRows(rows, true).map((r: any) => r.state), ["stalled", "active", "waiting", "ready"]);
    assert.equal(subagentsModule.__test__.widgetTickMs(["ready", "waiting"]), 1000);
    const snapshot = classifyStatus(createStatusState({ startTimeMs: 0 }), 1);
    assert.equal(subagentsModule.__test__.widgetState(snapshot, "working", true), "working", "merged but still working is not ready");
    assert.equal(subagentsModule.__test__.widgetState(snapshot, "ready", true), "ready");
    assert.equal(subagentsModule.__test__.widgetState(snapshot, undefined, true), "ready");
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
    const merged = (o: Parameters<typeof fakeGit>[0]) => subagentsModule.__test__.isWorktreeMerged("/wt", "/src", fakeGit(o).git);

    it("is merged when new commits are in the source HEAD and only a node_modules symlink is untracked", async () => {
      const { git, calls } = fakeGit({ status: "?? node_modules\n" });
      assert.equal(await subagentsModule.__test__.isWorktreeMerged("/wt", "/src", git), true);
      assert.ok(calls.includes("/src merge-base --is-ancestor h2 HEAD"));
    });

    it("is not merged when dirty, unmerged, without new commits, or on git errors", async () => {
      assert.equal(await merged({ status: " M a.ts\n" }), false);
      assert.equal(await merged({ status: "?? node_modules/\n" }), false);
      assert.equal(await merged({ ancestor: false }), false);
      assert.equal(await merged({ reflog: "h2\n" }), false);
      assert.equal(await merged({ reflog: "" }), false);
      assert.equal(await subagentsModule.__test__.isWorktreeMerged("/wt", "/src", async () => { throw new Error("no git"); }), false);
    });
  });

  it("truncates the right-hand status instead of overflowing when it alone is too wide", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.borderLine, "function");

    const line = testApi.borderLine(" A ", " 999 msgs (999.9KB) ", 16);
    assert.equal(visibleWidth(line), 16);
  });

  it("handles ultra-narrow widths without exceeding the width contract", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.renderFlockPanelLines, "function");

    const widths = [0, 1, 2];
    for (const width of widths) {
      const startTime = Date.now() - 5_000;
      const lines = testApi.renderFlockPanelLines([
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
  const testApi = (subagentsModule as any).__test__;

  describe("formatTokens", () => {
    it("renders raw counts below 1k, 1 decimal below 10k, rounded k above", () => {
      assert.equal(testApi.formatTokens(850), "850");
      assert.equal(testApi.formatTokens(3200), "3.2k");
      assert.equal(testApi.formatTokens(45000), "45k");
    });
  });

  describe("contextWindowFor", () => {
    it("maps known model families and returns undefined otherwise", () => {
      assert.equal(testApi.contextWindowFor("claude-sonnet-4-6"), 200_000);
      assert.equal(testApi.contextWindowFor("gemini-2.5-pro"), 1_000_000);
      assert.equal(testApi.contextWindowFor("some-unknown-model"), undefined);
      assert.equal(testApi.contextWindowFor(null), undefined);
    });
  });

  describe("formatContextUsage", () => {
    it("shows a percent gauge when the window is known", () => {
      assert.equal(testApi.formatContextUsage(36_000, 200_000), "18.0%/200k");
      assert.equal(testApi.formatContextUsage(500_000, 1_000_000), "50.0%/1.0M");
    });

    it("falls back to a window-less ctx label when unknown", () => {
      assert.equal(testApi.formatContextUsage(37_000, undefined), "37k ctx");
    });
  });

  describe("formatUsageSegments", () => {
    it("emits arrow/cache/cost segments, skipping zero fields", () => {
      const segs = testApi.formatUsageSegments({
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
        testApi.formatUsageSegments({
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
      assert.equal(strip(testApi.widgetIcon("active", 0)), "⠋");
      assert.equal(strip(testApi.widgetIcon("active", 120)), "⠙");
      assert.equal(strip(testApi.widgetIcon("working", 239)), "⠙");
      assert.equal(strip(testApi.widgetIcon("active", 1200)), "⠋"); // 10 frames wrap
    });

    it("uses distinct static glyphs for waiting, starting, stalled and asking", () => {
      assert.equal(strip(testApi.widgetIcon("waiting", 0)), "○");
      assert.equal(strip(testApi.widgetIcon("starting", 0)), "◌");
      assert.equal(strip(testApi.widgetIcon("stalled", 0)), "✗");
      assert.equal(strip(testApi.widgetIcon("asking", 0)), "?");
    });

    it("pulses question and review between their colour and bold-inverse; failed and done stay steady", () => {
      const { PALETTE, PULSE } = { PALETTE: paletteModule.PALETTE, PULSE: 700 };
      for (const [state, phase] of [["asking", "question"], ["review", "review"]] as const) {
        assert.equal(testApi.widgetIcon(state, 0, false), `${PALETTE[phase].ansi}${strip(testApi.widgetIcon(state, 0))}\x1b[0m`);
        assert.ok(testApi.widgetIcon(state, PULSE, false).startsWith(`\x1b[1;7m${PALETTE[phase].ansi}`));
        assert.equal(testApi.widgetIcon(state, PULSE * 2, false), testApi.widgetIcon(state, 0, false));
      }
      for (const state of ["stalled", "failed", "ready", "waiting"]) {
        assert.equal(testApi.widgetIcon(state, 0, false), testApi.widgetIcon(state, PULSE, false), state);
      }
    });

    it("paints every widget state in its palette colour", () => {
      const expected: Record<string, string> = {
        active: "working", working: "working", asking: "question", review: "review", waiting: "ready",
        idle: "ready", starting: "ready", interrupted: "interrupted", stalled: "failed", failed: "failed", ready: "done",
      };
      assert.deepEqual(testApi.WIDGET_PHASE, expected);
      for (const [state, phase] of Object.entries(expected)) {
        assert.ok(testApi.widgetIcon(state, 0, false).startsWith(paletteModule.PALETTE[phase as keyof typeof paletteModule.PALETTE].ansi), state);
      }
    });

    it("reduced motion: static glyphs, no pulse, no fast tick", () => {
      assert.equal(strip(testApi.widgetIcon("active", 0, true)), "◉");
      assert.equal(testApi.widgetIcon("active", 0, true), testApi.widgetIcon("active", 120, true));
      assert.equal(testApi.widgetIcon("asking", 0, true), testApi.widgetIcon("asking", 700, true));
      assert.equal(testApi.widgetTickMs(["active", "asking"], true), 1000);
      assert.equal(testApi.widgetTickMs([], true), null);
    });
  });

  describe("widget ticking and header", () => {
    it("ticks fast only while some row animates and not at all without children", () => {
      assert.equal(testApi.widgetTickMs([]), null);
      assert.equal(testApi.widgetTickMs(["waiting", "starting"]), 1000);
      assert.equal(testApi.widgetTickMs(["waiting", "active"]), 120);
      assert.equal(testApi.widgetTickMs(["stalled", "failed"]), 1000, "failed rows are steady");
      assert.equal(testApi.widgetTickMs(["asking"]), 120);
    });

    it("counts children per state in a fixed order", () => {
      assert.equal(testApi.formatStateCounts(["waiting", "active", "stalled", "active", "asking"]), "2 active · 1 asking · 1 waiting · 1 stalled");
      assert.equal(testApi.formatStateCounts([]), "");
    });

    it("shows asking only from the published question phase", () => {
      const state = createStatusState({ startTimeMs: 0 });
      const asking = observeStatus(state, { snapshot: "present", updatedAt: 10, sequence: 1, phase: "waiting", active: false, waitingSince: 10, latestEvent: "ask_question" }, 10);
      const snapshot = classifyStatus(asking, 20);
      assert.equal(testApi.widgetState(snapshot), "waiting");
      assert.match(testApi.widgetRowLabel("asking", snapshot), /^ asking/);
      assert.equal(testApi.widgetState(snapshot, "working"), "working");
      assert.equal(testApi.widgetState(classifyStatus(state, 20), "question"), "asking");
    });

    it("drops the name, abbreviates counts to glyphs, then drops the goal badge, before truncating", () => {
      const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
      const states = ["waiting", "asking", "waiting", "stalled", "ready"];
      const panel = { flockOn: true, autoApprove: false, goal: { objective: "x", criteria: [], status: "active" } };
      const header = (width: number) => strip(testApi.panelHeader(states, width, 0, panel));
      assert.match(header(120), /^╭ 🦆 FLOCK · ◉ IN PROGRESS · 1 asking · 2 waiting · 1 stalled · 1 ready to close ─+ mode ● auto ○ ╮$/);
      assert.match(header(90), /^╭ ◉ IN PROGRESS · 1 asking · 2 waiting · 1 stalled · 1 ready to close ─+ mode ● auto ○ ╮$/);
      assert.match(header(60), /^╭ 🦆 FLOCK · ◉ IN PROGRESS · 1\? 2○ 1✗ 1✓ ─+ mode ● auto ○ ╮$/);
      assert.match(header(48), /^╭ 🦆 FLOCK · 1\? 2○ 1✗ 1✓ ─+ mode ● auto ○ ╮$/);
      assert.match(header(34), /^╭ 1\? 2○ 1✗ 1✓ ─+ mode ● auto ○ ╮$/);
      for (const width of [120, 90, 60, 48, 34, 24, 12, 3]) assert.equal(visibleWidth(testApi.panelHeader(states, width, 0, panel)), width);
    });
  });
});

describe("tmux.ts", () => {
  describe("shellEscape", () => {
    it("wraps in single quotes", () => {
      assert.equal(shellEscape("hello"), "'hello'");
    });

    it("escapes single quotes", () => {
      assert.equal(shellEscape("it's"), "'it'\\''s'");
    });

    it("handles empty string", () => {
      assert.equal(shellEscape(""), "''");
    });

    it("handles special characters", () => {
      const input = 'echo "hello $world" && rm -rf /';
      const escaped = shellEscape(input);
      assert.ok(escaped.startsWith("'"));
      assert.ok(escaped.endsWith("'"));
      // Inside single quotes, everything is literal
      assert.ok(escaped.includes("$world"));
    });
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
    assert.deepEqual([...active].sort(), ["bash", "read", "subagent", "subagent_message", "subagents_list"]);
    await cmd.handler("off", ctx);
    assert.deepEqual(active, ["read", "bash"]);
    assert.deepEqual(entries.map((e) => e.data.on), [true, false]);
  });

  it("delivers steers to pi children through the session inbox, not the pane", async () => {
    const testApi = (subagentsModule as any).__test__;
    const { drainInbox } = await import("../pi-extension/subagents/subagent-done.ts");
    const dir = mkdtempSync(join(tmpdir(), "pi-inbox-"));
    const running = {
      id: "p1", name: "svc-a", task: "", surface: "pane-9", startTime: 0,
      sessionFile: join(dir, "a.jsonl"), interactive: true, persistent: true,
      statusState: createStatusState({ startTimeMs: 0 }),
    };
    assert.deepEqual(testApi.steerSubagent(running, "Goal: x\nScope: y"), { ok: true });
    assert.deepEqual(testApi.steerSubagent(running, "second"), { ok: true });
    // Newlines survive (no pane typing); both queued messages come out in order.
    const sent: string[][] = [];
    const texts = (messages: any[]) => messages.map((message) => message.text);
    assert.deepEqual(texts(drainInbox(running.sessionFile, (messages) => { sent.push(texts(messages)); })), ["Goal: x\nScope: y", "second"]);
    assert.deepEqual(drainInbox(running.sessionFile, (messages) => { sent.push(texts(messages)); }), []);
    assert.deepEqual(sent, [["Goal: x\nScope: y", "second"]]);
    rmSync(dir, { recursive: true, force: true });
  });

  it("re-queues inbox lines in order when the send throws, and delivers them next tick", async () => {
    const { drainInbox } = await import("../pi-extension/subagents/subagent-done.ts");
    const dir = mkdtempSync(join(tmpdir(), "pi-inbox-"));
    const sessionFile = join(dir, "a.jsonl");
    const inbox = `${sessionFile}.inbox`;
    writeFileSync(inbox, '{"v":2,"text":"one"}\n{"v":2,"text":"two"}\n');
    assert.deepEqual(drainInbox(sessionFile, () => {
      // The parent appends while the send is in flight; it must stay behind the re-queued lines.
      writeFileSync(inbox, '{"v":2,"text":"three"}\n', { flag: "a" });
      throw new Error("send failed");
    }), []);
    assert.equal(readFileSync(inbox, "utf8"), '{"v":2,"text":"one"}\n{"v":2,"text":"two"}\n{"v":2,"text":"three"}\n');
    const sent: string[][] = [];
    const texts = (messages: any[]) => messages.map((message) => message.text);
    assert.deepEqual(texts(drainInbox(sessionFile, (messages) => { sent.push(texts(messages)); })), ["one", "two", "three"]);
    assert.deepEqual(sent, [["one", "two", "three"]]);
    assert.deepEqual(readdirSync(dir), []);
    rmSync(dir, { recursive: true, force: true });
  });

  it("re-queues a crashed child's taken files in front of the inbox on start", async () => {
    const { listTakenFiles, requeueInFront } = await import("../pi-extension/subagents/subagent-done.ts");
    const dir = mkdtempSync(join(tmpdir(), "pi-inbox-"));
    const inbox = join(dir, "a.jsonl.inbox");
    writeFileSync(`${inbox}.taken.1.20`, '{"text":"b"}\n');
    writeFileSync(`${inbox}.taken.1.3`, '{"text":"a"}\n');
    writeFileSync(inbox, '{"text":"c"}\n');
    requeueInFront(inbox, listTakenFiles(inbox));
    assert.equal(readFileSync(inbox, "utf8"), '{"text":"a"}\n{"text":"b"}\n{"text":"c"}\n');
    assert.deepEqual(readdirSync(dir), ["a.jsonl.inbox"]);
    rmSync(dir, { recursive: true, force: true });
  });

  it("orchestrator mode is on by default at top level, shows the flock panel (no footer, card or old widget) and honours a persisted off", () => {
    const boot = (entries: any[], subagentSession?: string) => {
      const { api } = createMockExtensionApi();
      const handlers = new Map<string, Function>();
      let active = ["read"];
      const status: Record<string, string | undefined> = {};
      const widgets = new Map<string, any>();
      api.on = (event: string, fn: Function) => handlers.set(event, fn);
      api.getActiveTools = () => active;
      api.setActiveTools = (names: string[]) => { active = names; };
      (subagentsModule as any).default(api);
      const saved = process.env.PI_SUBAGENT_SESSION;
      if (subagentSession) process.env.PI_SUBAGENT_SESSION = subagentSession;
      else delete process.env.PI_SUBAGENT_SESSION;
      try {
        handlers.get("session_start")!({}, {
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
    assert.deepEqual(fresh.panel(), ["🦆 FLOCK · no children · mode ● auto ○ · /flock"]);
    assert.deepEqual([...fresh.widgets.keys()], ["flock-panel"], "no workflow-progress card, no subagent-status box");
    assert.equal(fresh.status.orchestrator, undefined, "no footer status");
    assert.equal(fresh.status["auto-approve"], undefined);
    assert.equal(fresh.status["orchestrator-goal"], undefined);

    const off = boot([{ type: "custom", customType: "subagents-orchestrate", data: { on: false } }]);
    assert.equal(off.active.includes("subagent"), false);
    assert.deepEqual(off.panel(), ["🦆 flock off · /flock"]);

    const child = boot([], "/tmp/child.jsonl");
    assert.equal(child.active.includes("subagent"), false);
    assert.equal(child.widgets.get("flock-panel"), undefined, "children keep their own card");
    assert.equal(child.status.orchestrator, undefined);
  });

  it("canonicalDir treats a symlinked path and its target as one directory", async () => {
    const testApi = (subagentsModule as any).__test__;
    const { symlinkSync, realpathSync } = await import("node:fs");
    const dir = mkdtempSync(join(tmpdir(), "pi-canon-"));
    mkdirSync(join(dir, "real"));
    symlinkSync(join(dir, "real"), join(dir, "link"));
    assert.equal(testApi.canonicalDir(join(dir, "link")), realpathSync(join(dir, "real")));
    assert.equal(testApi.canonicalDir(join(dir, "real", "..", "real")), realpathSync(join(dir, "real")));
    // Missing dirs fall back to a plain resolve instead of throwing.
    assert.equal(testApi.canonicalDir("/nonexistent/x/../y"), "/nonexistent/y");
    rmSync(dir, { recursive: true, force: true });
  });

  it("names artifact and script files exactly as before the slug/stamp helpers", () => {
    const { slug, stamp } = (subagentsModule as any).__test__;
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
    const { goalEnvParts } = (subagentsModule as any).__test__;
    assert.deepEqual(goalEnvParts(true, "Intent: x\nGoal: Ship it\n"), [`PI_SUBAGENT_GOAL=${shellEscape("Ship it")}`]);
    assert.deepEqual(goalEnvParts(true, "no header"), []);
    assert.deepEqual(goalEnvParts(false, "Goal: Ship it"), []);
  });

  describe("buildChildCommand", () => {
    const { buildChildCommand } = (subagentsModule as any).__test__;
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

    it("keeps the spawn and resume file names and builds the same running record", () => {
      withTempDir((dir) => {
        const spawn = build(dir, false);
        const resume = build(dir, true);
        assert.equal(spawn.script.scriptPath, join(dir, "subagent-scripts", "svc-s1.sh"));
        assert.match(resume.script.scriptPath, /subagent-scripts\/svc-resume-\d+\.sh$/);
        assert.match(spawn.command, /context\/svc-[\d-T]+\.md/);
        assert.match(resume.command, /subagent-resume\/svc-[\d-T]+\.md/);
        assert.match(resume.script.scriptPreamble, /# Resume message file: /);
        const { statusState: _a, id: _b, launchScriptFile: _c, activityFile: _d, ...record } = spawn.running;
        const { statusState: _e, id: _f, launchScriptFile: _g, activityFile: _h, ...resumed } = resume.running;
        assert.deepEqual(resumed, record);
        assert.deepEqual(record, {
          name: "svc", task: "Goal: Ship it", agent: "repo", surface: "%7", startTime: 0, sessionFile: join(dir, "child.jsonl"),
          interactive: true, persistent: true, cwd: "/tmp/repo", sourceCwd: "/tmp/src", intent: "fix",
        });
      });
    });
  });

  it("resumes persistent sessions as persistent, others as autonomous", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.deepEqual(testApi.resolveResumeLaunchBehavior({ autoExit: false }), { autoExit: false, interactive: true });
    assert.deepEqual(testApi.resolveResumeLaunchBehavior({ autoExit: true }), { autoExit: true, interactive: false });
  });

  it("ships a persistent repo agent with the full default toolset", () => {
    const testApi = (subagentsModule as any).__test__;
    const repo = testApi.discoverAgentDefinitions().find((a: any) => a.name === "repo");
    assert.ok(repo);
    assert.equal(repo.autoExit, false);
    assert.equal(repo.tools, undefined);
  });
});

describe("tmux column layout", () => {
  it("groups panes into columns and fills each up to two before opening a new one", async () => {
    const { groupPanesIntoColumns, chooseSubagentSplit } = await import("../pi-extension/subagents/tmux.ts");
    const pane = (id: string, left: number, top: number) => ({ id, left, top });

    // Only the orchestrator → new column.
    assert.deepEqual(chooseSubagentSplit(groupPanesIntoColumns([pane("%0", 0, 0)]), 0), { direction: "new-column" });

    // One child in column 1 → stack below it.
    const one = groupPanesIntoColumns([pane("%0", 0, 0), pane("%1", 80, 0)]);
    assert.deepEqual(chooseSubagentSplit(one, 0), { direction: "down", from: "%1" });

    // Column 1 full → new column.
    const two = groupPanesIntoColumns([pane("%0", 0, 0), pane("%2", 80, 25), pane("%1", 80, 0)]);
    assert.deepEqual(two[1].map((p) => p.id), ["%1", "%2"]);
    assert.deepEqual(chooseSubagentSplit(two, 0), { direction: "new-column" });

    // A pane closed in column 1 → refill it before using column 2's slot.
    const gap = groupPanesIntoColumns([pane("%0", 0, 0), pane("%2", 60, 0), pane("%3", 120, 0), pane("%4", 120, 25)]);
    assert.deepEqual(chooseSubagentSplit(gap, 0), { direction: "down", from: "%2" });
  });

  it("places children 1-6 two per column right of the lead", async () => {
    const { groupPanesIntoColumns, chooseSubagentSplit } = await import("../pi-extension/subagents/tmux.ts");
    // Simulate tmux: "down" stacks under the column's top pane, "new-column" opens at the right edge.
    let panes = [{ id: "%0", left: 0, top: 0 }];
    const choices: string[] = [];
    for (let n = 1; n <= 6; n++) {
      const choice = chooseSubagentSplit(groupPanesIntoColumns(panes), 0);
      choices.push(choice.direction === "down" ? `down:${choice.from}` : "new-column");
      const id = `%${n}`;
      if (choice.direction === "down") panes.push({ id, left: panes.find((p) => p.id === choice.from)!.left, top: 20 });
      else panes.push({ id, left: Math.max(...panes.map((p) => p.left)) + 10, top: 0 });
    }
    assert.deepEqual(choices, ["new-column", "down:%1", "new-column", "down:%3", "new-column", "down:%5"]);
    const columns = groupPanesIntoColumns(panes).map((column) => column.map((p) => p.id));
    assert.deepEqual(columns, [["%0"], ["%1", "%2"], ["%3", "%4"], ["%5", "%6"]]);
  });

  it("splits width and height equally (160x40, lead + 5 children)", async () => {
    const { equalSplit } = await import("../pi-extension/subagents/tmux.ts");
    // Columns: lead, 2, 2, 1 → 4 columns with 3 separators; tmux hands leftovers to the last.
    assert.equal(equalSplit(160, 4), 39);
    assert.equal(equalSplit(40, 2), 19);
    assert.equal(equalSplit(40, 1), 40);
    assert.equal(equalSplit(120, 3), 39);
  });

  it("never resizes panes on phase or state changes", async () => {
    const tmux = await import("../pi-extension/subagents/tmux.ts");
    assert.equal((tmux as any).updateSurfaceWeight, undefined);
    assert.equal((tmux as any).flagSurfaceAttention, undefined);
    const dir = mkdtempSync(join(tmpdir(), "pi-layout-"));
    const log = join(dir, "log");
    writeFileSync(join(dir, "tmux"), `#!/bin/sh\necho "$@" >> ${log}\ncase "$1" in list-panes) echo "%0 0 0 160 40"; echo "%1 81 0 160 40";; esac\n`, { mode: 0o755 });
    const prev = { path: process.env.PATH, pane: process.env.TMUX_PANE, tmux: process.env.TMUX };
    process.env.PATH = `${dir}:${prev.path}`;
    process.env.TMUX_PANE = "%0";
    process.env.TMUX = "/tmp/fake,1,0";
    try {
      // Phase changes are only read, never acted on with a resize.
      tmux.readChildPhases();
      await new Promise((resolve) => setTimeout(resolve, 250));
      assert.ok(!existsSync(log) || !readFileSync(log, "utf8").includes("resize-pane"));
      // Close still rebalances (positive control).
      tmux.closeSurface("%2");
      await new Promise((resolve) => setTimeout(resolve, 250));
      assert.match(readFileSync(log, "utf8"), /resize-pane -t %0 -x 79/);
    } finally {
      process.env.PATH = prev.path;
      restoreEnvVar("TMUX_PANE", prev.pane);
      restoreEnvVar("TMUX", prev.tmux);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("tmux pane chrome", () => {
  it("peek popup needs tmux 3.2 and non-flock panes keep a custom fallback", async () => {
    const { supportsPopup, childBorderFormat } = await import("../pi-extension/subagents/tmux.ts");
    assert.deepEqual(["tmux 3.1c", "tmux 3.2a", "tmux 3.8", "tmux next-3.4", "tmux master", "tmux 2.9"].map(supportsPopup), [false, true, true, true, true, false]);
    assert.ok(childBorderFormat("#{pane_title}").endsWith(",#{pane_title}}}"));
  });

  /**
   * Minimal tmux format evaluator for the constructs our border uses:
   * #{?cond,a,b}, #{==:a,b}, #{||:a,b}, #{name}, `@option` conditions.
   */
  function renderBorder(format: string, vars: Record<string, string>): string {
    let i = 0;
    const value = (name: string) => vars[name] ?? "";
    function parseUntil(stops: string[]): string {
      let out = "";
      let depth = 0;
      while (i < format.length) {
        if (format.startsWith("#{", i)) { out += expr(); continue; }
        const ch = format[i];
        if (ch === "[" && format[i - 1] === "#") depth++;
        if (ch === "]" && depth) depth--;
        if (!depth && stops.includes(ch)) return out;
        out += ch;
        i++;
      }
      return out;
    }
    function expr(): string {
      i += 2;
      if (format[i] === "?") {
        i++;
        const cond = format.startsWith("#{", i) ? expr() : value(parseUntil([","]));
        i++;
        const yes = parseUntil([","]);
        i++;
        const no = parseUntil(["}"]);
        i++;
        return cond && cond !== "0" ? yes : no;
      }
      for (const op of ["==:", "||:"]) {
        if (format.startsWith(op, i)) {
          i += op.length;
          const left = parseUntil([","]);
          i++;
          const right = parseUntil(["}"]);
          i++;
          if (op === "==:") return left === right ? "1" : "0";
          return (left && left !== "0") || (right && right !== "0") ? "1" : "0";
        }
      }
      const name = parseUntil(["}"]);
      i++;
      return value(name);
    }
    return parseUntil([]);
  }
  const plain = (text: string) => text.replace(/#\[[^\]]*\]/g, "");

  it("border format labels phases, buttons, the lead pane and other panes", async () => {
    const { childBorderFormat } = await import("../pi-extension/subagents/tmux.ts");
    const { PALETTE } = await import("../pi-extension/subagents/palette.ts");
    const fallback = '#{pane_index} "#{pane_title}"';
    const format = childBorderFormat(fallback);
    const child = { "@pi-child-label": "◆5 api", "@pi-child-color": "colour81", mouse: "1" };
    const expected: Record<string, string> = {
      working: "◆5 api · ⠹ working",
      question: "● ◆5 api · question",
      review: "● ◆5 api · review",
      done: "◆5 api · ✓ READY TO CLOSE",
      failed: "◆5 api · failed",
      ready: "◆5 api · idle",
      interrupted: "◆5 api · interrupted",
    };
    for (const [phase, label] of Object.entries(expected)) {
      const out = renderBorder(format, { ...child, "@pi-child-phase": phase, "@pi-child-spin": phase === "working" ? "⠹" : "" });
      // Zoom sits at the left edge so a long label never pushes it off.
      assert.equal(plain(out).trim(), `[⤢] ${label} [⧉ float] [✕ close]`, phase);
      assert.ok(out.includes(`#[fg=${PALETTE[phase as keyof typeof PALETTE].tmux}]`), phase);
    }
    // No spinner yet: no stray space before the word.
    assert.equal(plain(renderBorder(format, { ...child, "@pi-child-phase": "working", mouse: "" })).trim(), "◆5 api · working");
    // Phase-less children are no longer supported: the old attention flag does nothing.
    assert.equal(plain(renderBorder(format, { ...child, "@pi-child-attention": "1", mouse: "" })).trim(), "◆5 api");
    // Toggled buttons, dimmed, same control ranges as tmux's defaults.
    const toggled = renderBorder(format, { ...child, "@pi-child-phase": "ready", window_zoomed_flag: "1", pane_floating_flag: "1" });
    assert.ok(plain(toggled).startsWith("[⤡] ") && plain(toggled).endsWith("[⧉ dock] [✕ close]"));
    assert.ok(toggled.includes("#[fg=colour244]#[range=control|8]") && toggled.includes("#[range=control|7]") && toggled.includes("#[range=control|9]"));

    // Lead pane: labelled, buttons but no close.
    const lead = renderBorder(format, { "@pi-lead": "1", "@pi-lead-name": "pi-flock", mouse: "1", pane_index: "0", pane_title: "host" });
    assert.equal(plain(lead).trim(), "🦆 lead · pi-flock [⤢ zoom] [⧉ float]");
    assert.equal(plain(renderBorder(format, { "@pi-lead": "1", "@pi-lead-name": "x" })).trim(), "🦆 lead · x");
    // UX-1: a lead dialog waiting on the user leads the label with NEEDS YOU in the attention colour.
    const needsYou = renderBorder(format, { "@pi-lead": "1", "@pi-lead-name": "x", "@pi-lead-attention": "1" });
    assert.equal(plain(needsYou).trim(), "● NEEDS YOU  🦆 lead · x");
    assert.ok(needsYou.includes(`#[fg=${PALETTE.question.tmux}]#[reverse] ● NEEDS YOU`));
    // Any other pane keeps the user's format untouched.
    assert.equal(renderBorder(format, { mouse: "1", pane_index: "2", pane_title: "vim" }), '2 "vim"');

    // Balanced braces, so tmux parses the nested conditionals.
    let depth = 0;
    for (const ch of format.replaceAll("#{", "{")) {
      if (ch === "{") depth++;
      if (ch === "}") depth--;
      assert.ok(depth >= 0);
    }
    assert.equal(depth, 0);
  });

  it("upgrades every earlier pi-flock border format and leaves custom ones alone", async () => {
    const { childBorderFormat, ourBorderFallback } = await import("../pi-extension/subagents/tmux.ts");
    const user = '#{?pane_active,#[reverse],}#{pane_index}#[default] "#{pane_title}"#{?#{mouse},#[align=right]#[range=control|9][x]#[norange],}';
    const earlier = [
      `#{?@pi-child-label,#[fg=#{@pi-child-color}] #{@pi-child-label} #[default],${user}}`,
      `#{?@pi-child-label,#[fg=#{@pi-child-color}]#{?#{==:#{@pi-child-phase},done},#[fg=green] ✓ READY TO CLOSE#[fg=#{@pi-child-color}],}#{?#{?#{@pi-child-phase},#{?#{||:#{==:#{@pi-child-phase},question},#{==:#{@pi-child-phase},review}},1,},#{@pi-child-attention}},#[reverse] ● , }#{@pi-child-label} #[default],${user}}`,
      `#{?@pi-child-label,#[fg=#{@pi-child-color}]#{?#{?#{@pi-child-phase},#{?#{||:#{==:#{@pi-child-phase},question},#{==:#{@pi-child-phase},review}},1,},#{@pi-child-attention}},#[reverse] ● , }#{@pi-child-label}#{?@pi-child-phase, · #{?#{==:#{@pi-child-phase},working},#[fg=colour39]#{?@pi-child-spin,#{@pi-child-spin} ,}working,#{?#{==:#{@pi-child-phase},question},#[fg=colour214]question,#{?#{==:#{@pi-child-phase},review},#[fg=colour170]review,#{?#{==:#{@pi-child-phase},done},#[fg=colour42]✓ READY TO CLOSE,#{?#{==:#{@pi-child-phase},interrupted},#[fg=colour208]interrupted,#{?#{==:#{@pi-child-phase},failed},#[fg=colour203]failed,#{?#{==:#{@pi-child-phase},ready},#[fg=colour244]idle,#{@pi-child-phase}}}}}}}},} #[default]#{?#{mouse},#[align=right]#[fg=colour244]#[range=control|8][#{?#{window_zoomed_flag},⤡ unzoom,⤢ zoom}]#[norange] #[range=control|7][⧉ #{?#{pane_floating_flag},dock,float}]#[norange] #[range=control|9][✕ close]#[norange]#[default],},#{?@pi-lead,#[bold] 🦆 lead · #{@pi-lead-name} #[default]#{?#{mouse},#[align=right]#[fg=colour244]#[range=control|8][#{?#{window_zoomed_flag},⤡ unzoom,⤢ zoom}]#[norange] #[range=control|7][⧉ #{?#{pane_floating_flag},dock,float}]#[norange]#[default],},${user}}}`,
      // Before the lead's NEEDS YOU (UX-1).
      childBorderFormat(user).replace(/#\{\?@pi-lead-attention,[^}]*\}/, ""),
      childBorderFormat(user),
    ];
    assert.notEqual(earlier.at(-2), earlier.at(-1));
    for (const format of earlier) assert.equal(ourBorderFallback(format), user);
    assert.equal(ourBorderFallback(user), undefined);
    assert.equal(ourBorderFallback("#{?@pi-child-label,mine,#{pane_title}}"), undefined);
  });

});

describe("persistent child reporting (subagent-done.ts)", () => {
  it("renders each inbox kind with an [orchestrator … header", async () => {
    const { formatInboxMessage, isOrderText, ORCHESTRATOR_MARKER } = await import("../pi-extension/subagents/subagent-done.ts");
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

  async function bootChild(agent?: string, opts: { autoExit?: boolean; pane?: string } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "pi-report-"));
    const sessionFile = join(dir, "child.jsonl");
    const saved = {
      session: process.env.PI_SUBAGENT_SESSION,
      autoExit: process.env.PI_SUBAGENT_AUTO_EXIT,
      name: process.env.PI_SUBAGENT_NAME,
      agent: process.env.PI_SUBAGENT_AGENT,
      goal: process.env.PI_SUBAGENT_GOAL,
    };
    process.env.PI_SUBAGENT_SESSION = sessionFile;
    process.env.PI_SUBAGENT_NAME = "svc-a";
    if (opts.autoExit) process.env.PI_SUBAGENT_AUTO_EXIT = "1";
    else delete process.env.PI_SUBAGENT_AUTO_EXIT;
    delete process.env.PI_SUBAGENT_GOAL;
    if (agent) process.env.PI_SUBAGENT_AGENT = agent;
    else delete process.env.PI_SUBAGENT_AGENT;
    const handlers = new Map<string, Function[]>();
    const tools = new Map<string, any>();
    const shortcuts = new Map<string, any>();
    const commands = new Map<string, any>();
    const mod = await import("../pi-extension/subagents/subagent-done.ts");
    mod.default({
      on: (event: string, fn: Function) => handlers.set(event, [...(handlers.get(event) ?? []), fn]),
      registerShortcut: (key: string, shortcut: any) => shortcuts.set(key, shortcut),
      registerCommand: (name: string, command: any) => commands.set(name, command),
      registerTool: (tool: any) => tools.set(tool.name, tool),
      getAllTools: () => [],
    } as any);
    restoreEnvVar("PI_SUBAGENT_SESSION", saved.session);
    restoreEnvVar("PI_SUBAGENT_AUTO_EXIT", saved.autoExit);
    restoreEnvVar("PI_SUBAGENT_NAME", saved.name);
    restoreEnvVar("PI_SUBAGENT_AGENT", saved.agent);
    restoreEnvVar("PI_SUBAGENT_GOAL", saved.goal);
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
      const prev = process.env.PI_SUBAGENT_SESSION;
      const prevPane = process.env.TMUX_PANE;
      if (event === "session_start") delete process.env.PI_SUBAGENT_SESSION;
      else process.env.PI_SUBAGENT_SESSION = sessionFile;
      restoreEnvVar("TMUX_PANE", opts.pane);
      try {
        for (const fn of handlers.get(event) ?? []) fn(payload, ctx);
      } finally {
        restoreEnvVar("PI_SUBAGENT_SESSION", prev);
        restoreEnvVar("TMUX_PANE", prevPane);
      }
    };
    const theme = { bold: (t: string) => t, fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, inverse: (t: string) => t };
    const rawProgressLines = (width = 200, tui: any = null): string[] => widgets.get("workflow-progress")?.(tui, theme).render(width) ?? [];
    // Card text without ANSI and without the frame's corners, sides and trailing rule.
    const progressLines = (width = 200, tui: any = null) => rawProgressLines(width, tui)
      .map((l: string) => l.replace(/\x1b\[[0-9;]*m/g, "").replace(/^[╭│╰]/, "").replace(/[╮│╯]$/, "").replace(/[\s─]+$/, "").trim());
    const turn = (input: string, reply: string, source = "interactive") => {
      fire("input", { text: input, source });
      fire("agent_start");
      fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: reply }] }] });
    };
    const { deliverReports } = await import("../pi-extension/subagents/reports.ts");
    const takeReports = () => {
      const reports: Array<{ report: string; aborted: boolean }> = [];
      deliverReports(sessionFile, (report) => reports.push(report));
      return reports;
    };
    const ask = async (question: string) => {
      const prev = process.env.PI_SUBAGENT_SESSION;
      process.env.PI_SUBAGENT_SESSION = sessionFile;
      try {
        await tools.get("ask_question").execute("ask-1", { question }, undefined, undefined, ctx);
      } finally {
        restoreEnvVar("PI_SUBAGENT_SESSION", prev);
      }
    };
    return { fire, ask, ctx, sessionFile, widgets, shortcuts, commands, progressLines, rawProgressLines, turn, takeReports, takeReport: () => takeReports()[0] ?? null };
  }

  it("still reports a work order when the human answers its pending question in the pane", async () => {
    const child = await bootChild();
    child.fire("input", { text: "[orchestrator order] do the thing", source: "extension" });
    child.fire("agent_start");
    await child.ask("Which API?");
    child.fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "asked" }] }] });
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

  it("collapses child chrome to one line in small panes and keeps the tools list on demand", async () => {
    const { isCompactPane } = await import("../pi-extension/subagents/progress.ts");
    assert.equal(isCompactPane(40, 120), false);
    assert.equal(isCompactPane(19, 120), true);
    assert.equal(isCompactPane(40, 69), true);
    assert.equal(isCompactPane(undefined, 120), false);

    const child = await bootChild("repo");
    child.fire("session_start");
    child.turn("[orchestrator order] Goal: Make child panes readable when they are small and narrow\nScope: ui", "Status: done", "extension");
    assert.equal(child.progressLines(120, { terminal: { rows: 40 } }).length, 5);
    for (const [rows, width] of [[14, 120], [40, 60], [12, 20], [12, 3]]) {
      const lines = child.progressLines(width, { terminal: { rows } });
      assert.equal(lines.length, 1, `${rows}x${width}`);
      assert.equal(visibleWidth(child.rawProgressLines(width, { terminal: { rows } })[0]), width, `${rows}x${width}: ${lines[0]}`);
    }
    // The next step beats the goal on the one-line card.
    assert.match(child.progressLines(120, { terminal: { rows: 14 } })[0], /^✓ svc-a · \/quit to close · \/flock → lead$/);
    assert.equal(child.widgets.get("subagent-tools"), undefined);
    child.shortcuts.get("ctrl+alt+o").handler(child.ctx);
    assert.ok(child.widgets.get("subagent-tools"));

    // Short-lived children show the one-line card everywhere instead of the tools box.
    const scout = await bootChild("scout", { autoExit: true });
    scout.fire("session_start");
    assert.equal(scout.progressLines(200, { terminal: { rows: 60 } }).length, 1);
    assert.equal(scout.widgets.get("subagent-tools"), undefined);
  });

  it("says where to answer while a question is pending, full and compact (U-4)", async () => {
    const child = await bootChild("repo");
    child.fire("session_start");
    child.fire("input", { text: "[orchestrator order] Goal: Smoke test\ndo it", source: "extension" });
    child.fire("agent_start");
    await child.ask("dev or nonprod?");
    child.fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "asked" }] }] });
    const full = child.progressLines(120, { terminal: { rows: 40 } });
    assert.match(full[0], /^svc-a · \? WAITING FOR ANSWER/);
    assert.equal(full[1], "◎ Smoke test");
    assert.equal(full[3], "↪ Waiting for an answer · type it here, or /flock → a in the lead");
    assert.ok(child.rawProgressLines(120, { terminal: { rows: 40 } })[3].includes(`${paletteModule.PALETTE.question.ansi} ↪ Waiting`), "amber");
    assert.match(full[4], /^answer here, or \/flock → a in lead ─+ \/flock → Tools list$/, "footer names the next step");
    const compact = child.progressLines(60, { terminal: { rows: 14 } });
    assert.equal(compact.length, 1);
    assert.match(compact[0], /^\? svc-a · answer here, or \/flock → a in lead$/);
    // Answered: the step goes away.
    child.turn("nonprod", "Status: done");
    assert.doesNotMatch(child.progressLines(120, { terminal: { rows: 40 } }).join("\n"), /Waiting for an answer/);
  });

  it("names the next step on the card for review, done and failed (UX-2, UX-3)", async () => {
    const child = await bootChild("repo");
    child.fire("session_start");
    const card = () => child.progressLines(120, { terminal: { rows: 40 } });
    const compact = () => child.progressLines(60, { terminal: { rows: 14 } })[0];

    child.turn("[orchestrator order] Goal: Ship it", "Status: partial", "extension");
    assert.equal(card()[3], "↪ Reported · read it above, then /flock → Back to lead to reply");
    assert.ok(child.rawProgressLines(120, { terminal: { rows: 40 } })[3].includes(`${paletteModule.PALETTE.review.ansi} ↪ Reported`), "magenta");
    assert.match(card()[4], /^read the report · \/flock → lead ─+ \/flock → Tools list$/);
    assert.equal(compact(), "● svc-a · read the report · /flock → lead");

    child.turn("[orchestrator order] Goal: Ship it", "Status: done", "extension");
    assert.equal(card()[3], "↪ Done · /quit closes this pane, or /flock → Back to lead");
    assert.match(card()[4], /^\/quit to close · \/flock → lead ─+ \/flock → Tools list$/);
    assert.equal(compact(), "✓ svc-a · /quit to close · /flock → lead");

    child.fire("input", { text: "[orchestrator order] Goal: Ship it", source: "extension" });
    child.fire("agent_start");
    child.fire("agent_end", { messages: [{ role: "assistant", stopReason: "error", errorMessage: "overloaded", content: [] }] });
    assert.match(card()[0], /^svc-a · ✗ FAILED/);
    assert.equal(card()[3], "↪ Failed · read the error above, retry here, or /flock → Back to lead");
    // The footer key is highlighted: bold in the failed colour, like the other next steps.
    assert.ok(child.rawProgressLines(120, { terminal: { rows: 40 } })[4].includes(`${paletteModule.PALETTE.failed.ansi}see the error · /flock → lead`));
    assert.equal(compact(), "✗ svc-a · see the error · /flock → lead");

    // Idle and working have no step: the footer stays /flock.
    child.fire("agent_start");
    assert.ok(!card().some((line: string) => line.startsWith("↪")), card().join("\n"));
    assert.match(card().at(-1)!, /^\/flock ─+ \/flock → Tools list$/);
    // Stop the spinner and pulse timers this test started.
    child.fire("session_shutdown");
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
    assert.match(child.progressLines()[0], /\? WAITING FOR ANSWER/);
    // That order's own report decides from now on, through local turns too.
    child.turn("dev", "Status: partial");
    assert.match(child.progressLines()[0], /● REPORTED · REVIEW/);
    child.turn("why partial?", "blocked on x");
    assert.match(child.progressLines()[0], /● REPORTED · REVIEW/);
    assert.deepEqual(child.takeReports().map(({ report }) => report), ["Status: partial"]);
    child.fire("session_shutdown");
  });

  it("goes back to the lead from the child's /flock (UX-2)", async () => {
    const bin = mkdtempSync(join(tmpdir(), "fake-tmux-"));
    const log = join(bin, "calls.log");
    const fake = (panes: string) => writeFileSync(join(bin, "tmux"), `#!/bin/sh\necho "$*" >> ${shellEscape(log)}\ncase "$1" in list-panes) printf '%b' '${panes}' ;; esac\n`, { mode: 0o755 });
    const prevPath = process.env.PATH;
    const prevPane = process.env.TMUX_PANE;
    process.env.PATH = `${bin}:${prevPath}`;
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
    } finally {
      process.env.PATH = prevPath;
      restoreEnvVar("TMUX_PANE", prevPane);
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("derives the pane phase from the turn outcome and the report's Status line", async () => {
    const { childPhase, reportSaysDone } = await import("../pi-extension/subagents/subagent-done.ts");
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
    assert.equal(childPhase({ ...idle, reportStatus: "done", inboxPending: true }), "review");
    assert.equal(childPhase({ ...idle, reportStatus: "partial" }), "review");
    assert.equal(childPhase({ ...idle, reportStatus: "unknown" }), "review");
  });

  it("publishes @pi-child-phase on its pane only when it changes and shows READY TO CLOSE", async () => {
    const bin = mkdtempSync(join(tmpdir(), "fake-tmux-"));
    const log = join(bin, "calls.log");
    writeFileSync(join(bin, "tmux"), `#!/bin/sh\necho "$*" >> ${shellEscape(log)}\n`, { mode: 0o755 });
    const prevPath = process.env.PATH;
    process.env.PATH = `${bin}:${prevPath}`;
    try {
      const child = await bootChild("repo", { pane: "%42" });
      child.fire("session_start");
      child.turn("[orchestrator order] Goal: x", "**Status:** done", "extension");
      assert.match(child.progressLines()[0], /^◆42 svc-a · ✓ READY TO CLOSE ─+ \//);
      child.turn("[orchestrator order] more", "Status: partial", "extension");
      assert.match(child.progressLines()[0], /^◆42 svc-a · ● REPORTED · REVIEW/);
      child.turn("[orchestrator order] again", "Status: partial", "extension");
      child.fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "hi" }] }] });
      child.fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "hi" }] }] });
      assert.deepEqual(readFileSync(log, "utf8").trim().split("\n").filter((line) => line.startsWith("set-option") && line.includes("@pi-child-phase")).map((line) => line.split(" ")[5]),
        ["ready", "working", "done", "working", "review", "working", "review"], "turns without a new order keep the last report's phase (UX-4)");
      // Phase and border line colour in one tmux call.
      assert.match(readFileSync(log, "utf8"), /^set-option -p -t %42 @pi-child-phase ready ; set-option -p -t %42 pane-border-style fg=colour244$/m);
      assert.match(readFileSync(log, "utf8"), /@pi-child-phase done ; set-option -p -t %42 pane-border-style fg=colour42$/m);

      // A resumed pane keeps its published outcome until a new turn runs.
      writeFileSync(join(bin, "tmux"), `#!/bin/sh\ncase "$1" in show-options) echo done ;; *) echo "$*" >> ${shellEscape(log)} ;; esac\n`, { mode: 0o755 });
      writeFileSync(log, "");
      const resumed = await bootChild("repo", { pane: "%44" });
      resumed.fire("session_start");
      assert.match(resumed.progressLines()[0], /^◆44 svc-a · ✓ READY TO CLOSE/);
      assert.equal(readFileSync(log, "utf8"), "");
      resumed.fire("agent_start");
      assert.match(readFileSync(log, "utf8"), /@pi-child-phase working ; /m);
      // Stop its border spinner before PATH points back at the real tmux.
      resumed.fire("session_shutdown");

      // A work order already waiting in the inbox means the pane is not closable yet.
      const waiting = await bootChild("repo", { pane: "%43" });
      waiting.fire("session_start");
      writeFileSync(`${waiting.sessionFile}.inbox`, "");
      waiting.turn("[orchestrator order] Goal: y", "Status: done", "extension");
      assert.match(waiting.progressLines()[0], /^◆43 svc-a · ● REPORTED/);
    } finally {
      process.env.PATH = prevPath;
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("spins the pane border one tmux call at a time and clears it after work (mock timers)", async () => {
    const { createBorderSpinner } = await import("../pi-extension/subagents/subagent-done.ts");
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
    const bin = mkdtempSync(join(tmpdir(), "fake-tmux-"));
    const log = join(bin, "calls.log");
    writeFileSync(join(bin, "tmux"), `#!/bin/sh\necho "$*" >> ${shellEscape(log)}\n`, { mode: 0o755 });
    const prevPath = process.env.PATH;
    const prevMotion = process.env.PI_FLOCK_REDUCED_MOTION;
    process.env.PATH = `${bin}:${prevPath}`;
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
      await waitFor(() => /-u -t %42 @pi-child-spin$/.test(spins().at(-1) ?? ""), "cleared after work");

      writeFileSync(log, "");
      process.env.PI_FLOCK_REDUCED_MOTION = "1";
      const calm = await bootChild("repo", { pane: "%43" });
      calm.fire("agent_start");
      await sleep(700);
      calm.fire("session_shutdown");
      assert.deepEqual(spins(), [], "reduced motion: no spinner");
    } finally {
      process.env.PATH = prevPath;
      restoreEnvVar("PI_FLOCK_REDUCED_MOTION", prevMotion);
      rmSync(bin, { recursive: true, force: true });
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

describe("orchestrator workflow", () => {
  it("creates an intent worktree from HEAD without touching dirty source files", async () => {
    const { execFileSync } = await import("node:child_process");
    const { createIntentWorktree } = await import("../pi-extension/subagents/worktree.ts");
    const dir = mkdtempSync(join(tmpdir(), "pi-intent-"));
    const repo = join(dir, "source");
    mkdirSync(repo);
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    try {
      git(repo, "init", "-q");
      writeFileSync(join(repo, "source.txt"), "committed");
      git(repo, "add", "source.txt");
      git(repo, "-c", "user.name=Pi Test", "-c", "user.email=pi-test@example.invalid", "commit", "-qm", "fixture");
      writeFileSync(join(repo, "source.txt"), "uncommitted");
      const worktree = createIntentWorktree(repo, "second intent");
      assert.equal(git(worktree.path, "branch", "--show-current"), worktree.branch);
      assert.equal(readFileSync(join(worktree.path, "source.txt"), "utf8"), "committed");
      assert.equal(readFileSync(join(repo, "source.txt"), "utf8"), "uncommitted");
      const root = git(repo, "rev-parse", "--show-toplevel");
      assert.ok(worktree.path.startsWith(join(root, ".worktrees") + "/"));
      assert.equal(git(repo, "status", "--porcelain"), "M source.txt");
      const sibling = createIntentWorktree(worktree.path, "sibling intent");
      assert.ok(sibling.path.startsWith(join(root, ".worktrees") + "/"));
      assert.ok(!sibling.path.startsWith(worktree.path + "/"));
      assert.equal(readFileSync(join(repo, ".git", "info", "exclude"), "utf8").split("\n").filter((line) => line === "/.worktrees/").length, 1);
      assert.equal(existsSync(join(repo, ".gitignore")), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists the goal without prompting the agent and requires confirmation to complete it", async () => {
    const { api, sentUserMessages } = createMockExtensionApi();
    const entries: unknown[] = [];
    api.appendEntry = (customType: string, data: unknown) => entries.push({ type: "custom", customType, data });
    const { runGoal } = await import("../pi-extension/subagents/goal.ts");
    let confirm = false;
    const notes: string[] = [];
    const ctx = { hasUI: true, sessionManager: { getBranch: () => entries }, ui: { setStatus() {}, setWidget() {}, notify: (text: string) => notes.push(text), confirm: () => confirm } } as any;
    await runGoal(api, ctx, "set", "ship the contract");
    await runGoal(api, ctx, "check", "provider and consumer tests pass");
    await runGoal(api, ctx, "check", "x".repeat(501));
    await runGoal(api, ctx, "complete");
    assert.equal(entries.length, 2);
    assert.match(notes.at(-1)!, /1–500/);
    confirm = true;
    await runGoal(api, ctx, "complete");
    assert.deepEqual(entries.at(-1), { type: "custom", customType: "pi-orchestrator-goal", data: { objective: "ship the contract", criteria: ["provider and consumer tests pass"], status: "complete" } });
    assert.deepEqual(sentUserMessages, []);
  });
});

it("extracts the scoped child goal from plain and markdown work orders", async () => {
  const { workOrderGoal } = await import("../pi-extension/subagents/subagent-done.ts");
  assert.equal(workOrderGoal("Intent: provider\n\nGoal: Verify the contract\nContext: scratch"), "Verify the contract");
  assert.equal(workOrderGoal("**Goal:** Check the API\nScope: read only"), "Check the API");
  assert.equal(workOrderGoal("No work order header"), "");
});

it("scrolls long launch previews and requires approval again after editing", async () => {
  const task = Array.from({ length: 60 }, (_, i) => `Line ${i + 1}`).join("\n");
  let previews = 0;
  const ctx = { hasUI: true, ui: {
    custom: (factory: Function) => new Promise((done) => {
      const component = factory({ terminal: { rows: 24 }, requestRender() {} }, {}, {}, done);
      previews++;
      const first = component.render(64);
      // Same rounded frame as the flock panel, in amber because it waits for the user.
      const bare = first.map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, ""));
      // Position and scroll keys only when the work order needs scrolling (first preview, not the edited one).
      assert.match(bare[0], previews === 1 ? /^╭ ◆ APPROVE · Launch child ─+ 1–\d+ of \d+ ╮$/ : /^╭ ◆ APPROVE · Launch child ─+╮$/);
      assert.match(bare.at(-1), previews === 1 ? /^╰ Enter approve · E edit · ↑↓ PgUp\/Dn · Esc cancel ─+╯$/ : /^╰ Enter approve · E edit · Esc cancel ─+╯$/);
      assert.ok(bare.slice(1, -1).every((line: string) => line.startsWith("│") && line.endsWith("│")));
      assert.ok(first[0].includes(paletteModule.PALETTE.question.ansi));
      assert.ok(first.length <= 18);
      assert.ok(first.every((line: string) => visibleWidth(line) === 64));
      if (previews === 1) {
        assert.doesNotMatch(first.join("\n"), /Line 60/);
        component.handleInput("\x1b[6~");
        assert.doesNotMatch(component.render(64).join("\n"), /Line 1 /);
        component.handleInput("\x1b[F");
        assert.match(component.render(64).join("\n"), /Line 60/);
        component.handleInput("e");
      } else {
        assert.match(first.join("\n"), /Edited work order/);
        component.handleInput("\r");
      }
      component.dispose();
    }),
    editor: async (_title: string, initial: string) => {
      assert.equal(initial, task);
      return "Edited work order";
    },
  } } as Parameters<typeof approvePane>[0];
  assert.equal(await approvePane(ctx, undefined, "Launch child", [], task), "Edited work order");
  assert.equal(previews, 2);
});

it("serializes pane approval and refuses cancelled or headless launches", async () => {
  let shown = 0;
  let cancel!: () => void;
  const ctx = { hasUI: true, ui: { custom(factory: Function) {
    shown++;
    return new Promise((done) => {
      const component = factory({}, {}, {}, done);
      cancel = () => { component.handleInput("\x1b"); component.dispose(); };
    });
  } } } as Parameters<typeof approvePane>[0];
  const controller = new AbortController();
  const first = approvePane(ctx, undefined, "first", [], "task");
  const second = approvePane(ctx, controller.signal, "second", [], "task");
  await Promise.resolve();
  assert.equal(shown, 1);
  controller.abort();
  cancel();
  assert.equal(await first, undefined);
  assert.equal(await second, undefined);
  assert.equal(await approvePane({ ...ctx, hasUI: false }, undefined, "headless", [], "task"), undefined);
  assert.equal(shown, 1);
});

describe("lead needs you (UX-1)", () => {
  /** Fake tmux on PATH for lead pane %98; `attention()` and `messages()` read the logged calls. */
  function withFakeLeadTmux(run: (tmux: { attention: () => string[]; messages: () => Promise<string[]> }) => Promise<void>) {
    return async () => {
      const dir = mkdtempSync(join(tmpdir(), "pi-ux1-"));
      const log = join(dir, "log");
      writeFileSync(join(dir, "tmux"), `#!/bin/sh\necho "$@" >> ${log}\n`, { mode: 0o755 });
      const prev = { path: process.env.PATH, pane: process.env.TMUX_PANE, tmux: process.env.TMUX };
      process.env.PATH = `${dir}:${prev.path}`;
      process.env.TMUX_PANE = "%98";
      process.env.TMUX = "/tmp/fake,1,0";
      const calls = () => (existsSync(log) ? readFileSync(log, "utf8") : "").split("\n").filter(Boolean);
      try {
        await run({
          attention: () => calls().filter((line) => line.includes("@pi-lead-attention")),
          // display-message runs async: give in-flight calls time to land. `-p` focus queries are not messages.
          messages: async () => { await new Promise((resolve) => setTimeout(resolve, 200)); return calls().filter((line) => line.startsWith("display-message -t")); },
        });
      } finally {
        process.env.PATH = prev.path;
        restoreEnvVar("TMUX_PANE", prev.pane);
        restoreEnvVar("TMUX", prev.tmux);
        rmSync(dir, { recursive: true, force: true });
      }
    };
  }
  const SET = "set-option -p -t %98 @pi-lead-attention 1";
  const UNSET = "set-option -p -u -t %98 @pi-lead-attention";
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve)); };

  it("marks the border while an approval waits, clears it on approve, cancel and abort, and rings once per prompt", withFakeLeadTmux(async ({ attention, messages }) => {
    const opened: any[] = [];
    const ctx = { hasUI: true, ui: { custom: (factory: Function) => new Promise((done) => {
      opened.push(factory({ terminal: { rows: 24 }, requestRender() {} }, {}, {}, done));
    }) } } as Parameters<typeof approvePane>[0];

    const approved = approvePane(ctx, undefined, "Launch api", [], "task");
    await settle();
    assert.deepEqual(attention(), [SET]);
    // Redraws and scrolling never ring again.
    for (let i = 0; i < 5; i++) opened[0].render(80);
    opened[0].handleInput("\x1b[B");
    opened[0].handleInput("\r");
    assert.equal(await approved, "task");
    assert.deepEqual(attention(), [SET, UNSET]);
    assert.deepEqual(await messages(), ["display-message -t %98 🦆 lead needs you: Launch api"]);

    const cancelled = approvePane(ctx, undefined, "Reopen api", [], "task");
    await settle();
    assert.deepEqual(attention(), [SET, UNSET, SET]);
    opened[1].handleInput("\x1b");
    assert.equal(await cancelled, undefined);
    assert.deepEqual(attention(), [SET, UNSET, SET, UNSET]);

    const controller = new AbortController();
    const aborted = approvePane(ctx, controller.signal, "Launch web", [], "task");
    await settle();
    controller.abort();
    assert.equal(await aborted, undefined);
    assert.deepEqual(attention(), [SET, UNSET, SET, UNSET, SET, UNSET]);
    assert.deepEqual((await messages()).map((line) => line.split(": ")[1]), ["Launch api", "Reopen api", "Launch web"]);

    // Auto-approval and headless launches never wait on the user.
    assert.equal(await approvePane(ctx, undefined, "auto", [], "task", true), "task");
    assert.equal(await approvePane({ ...ctx, hasUI: false }, undefined, "headless", [], "task"), undefined);
    assert.equal(attention().length, 6);
  }));

  it("marks the border while the lead's ask_user_question dialog is open", withFakeLeadTmux(async ({ attention, messages }) => {
    const { api } = createMockExtensionApi();
    const handlers = new Map<string, Function[]>();
    api.on = (event: string, fn: Function) => handlers.set(event, [...(handlers.get(event) ?? []), fn]);
    (subagentsModule as any).default(api);
    const fire = (event: string, payload: object) => { for (const fn of handlers.get(event) ?? []) fn({ type: event, ...payload }, {}); };
    fire("tool_execution_start", { toolCallId: "t1", toolName: "bash", args: {} });
    assert.deepEqual(attention(), []);
    fire("tool_execution_start", { toolCallId: "t2", toolName: "ask_user_question", args: { question: "Ship v1 or v2?\nmore" } });
    assert.deepEqual(attention(), [SET]);
    fire("tool_execution_end", { toolCallId: "t1", toolName: "bash", result: {}, isError: false });
    assert.deepEqual(attention(), [SET]);
    fire("tool_execution_end", { toolCallId: "t2", toolName: "ask_user_question", result: {}, isError: true });
    assert.deepEqual(attention(), [SET, UNSET]);
    assert.deepEqual(await messages(), ["display-message -t %98 🦆 lead needs you: Ship v1 or v2?"]);
  }));
});

it("detaches both auto-exit and persistent pane watchers on reload", () => {
  const { shouldCloseAfterWatchError, CLOSE_ON_SHUTDOWN } = subagentsModule.__test__;
  assert.equal(shouldCloseAfterWatchError(false, AbortSignal.abort()), false);
  assert.equal(shouldCloseAfterWatchError(true, AbortSignal.abort()), false);
  assert.equal(shouldCloseAfterWatchError(false, AbortSignal.abort(CLOSE_ON_SHUTDOWN)), true);
  assert.equal(shouldCloseAfterWatchError(true, AbortSignal.abort(CLOSE_ON_SHUTDOWN)), false);
});

it("pulses attention states only while the pane is unfocused and right-aligns the tools hint", async () => {
  const { registerProgress, PULSE_INTERVAL_MS } = await import("../pi-extension/subagents/progress.ts");
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const { api } = createMockExtensionApi();
    const handlers = new Map<string, Function>();
    api.on = (key: string, handler: Function) => handlers.set(key, handler);
    const theme = { fg: (c: string, text: string) => (c === "dim" ? `{${text}}` : text), bg: (_: string, text: string) => text, bold: (text: string) => text, inverse: (text: string) => `[${text}]` };
    let renders = 0;
    const tui = { terminal: { rows: 40 }, requestRender: () => renders++ };
    let widget: any;
    let focused = false;
    let state: any = { title: "WAITING FOR ANSWER", glyph: "?", color: "warning", attention: true, summary: "svc-a" };
    registerProgress(api, () => state, { compact: "auto", hint: "Ctrl+Alt+O tools", focused: () => focused });
    const ctx = { hasUI: true, sessionManager: { getBranch: () => [] }, ui: { setWidget: (_k: string, f: Function) => { widget = f(tui, theme); } } };
    handlers.get("session_start")!({}, ctx);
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

    // Full card: hint right-aligned on the footer; none in compact mode.
    const full = widget.render(100).map(strip);
    assert.match(full.at(-1), /^╰ \{\/flock\} ─+ \{Ctrl\+Alt\+O tools\} ╯$/);
    assert.equal(visibleWidth(full.at(-1)), 100);
    assert.doesNotMatch(widget.render(69).concat(widget.render(40)).join("\n"), /Ctrl/);
    tui.terminal.rows = 12;
    assert.doesNotMatch(widget.render(100).join("\n"), /Ctrl/);

    // Calm states and shutdown stop the pulse.
    focused = false;
    state = { title: "READY TO CLOSE", glyph: "✓", color: "success", summary: "svc-a" };
    handlers.get("session_start")!({}, ctx);
    mock.timers.tick(PULSE_INTERVAL_MS * 4);
    assert.equal(renders, 4);
    state = { ...state, attention: true };
    handlers.get("session_start")!({}, ctx);
    handlers.get("session_shutdown")!({}, ctx);
    mock.timers.tick(PULSE_INTERVAL_MS * 4);
    assert.equal(renders, 4);
  } finally {
    mock.timers.reset();
  }
});

it("paints the child card in the same palette colour as the lead widget for every phase", async () => {
  const { registerProgress } = await import("../pi-extension/subagents/progress.ts");
  const { PALETTE } = paletteModule;
  const testApi = (subagentsModule as any).__test__;
  const theme = { fg: (_c: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text, inverse: (text: string) => text };
  const snapshot = classifyStatus(createStatusState({ startTimeMs: 0 }), 1);
  for (const phase of Object.keys(PALETTE) as Array<keyof typeof PALETTE>) {
    const { api } = createMockExtensionApi();
    const handlers = new Map<string, Function>();
    api.on = (key: string, handler: Function) => handlers.set(key, handler);
    let widget: any;
    registerProgress(api, () => ({ title: phase.toUpperCase(), glyph: "•", color: "accent", phase }), { compact: "always" });
    handlers.get("session_start")!({}, { hasUI: true, sessionManager: { getBranch: () => [] }, ui: { setWidget: (_k: string, f: Function) => { widget = f(null, theme); } } });
    assert.ok(widget.render(80)[0].startsWith(`${paletteModule.ACCENT}╭${paletteModule.RESET} ${PALETTE[phase].ansi}•`), phase);
    handlers.get("session_shutdown")!({}, {});
    // Whenever a phase is published, the lead widget row shows the same colour and glyph as the card.
    const row = testApi.widgetState(snapshot, phase);
    assert.equal(testApi.WIDGET_PHASE[row], phase, phase);
    assert.equal(testApi.widgetGlyph(row, 0, true), PALETTE[phase].glyph, `${phase} glyph`);
  }
});

it("prefers the published phase over activity data; activity only flags a stall", () => {
  const testApi = (subagentsModule as any).__test__;
  const start = createStatusState({ startTimeMs: 0 });
  const waiting = classifyStatus(observeStatus(start, { snapshot: "present", updatedAt: 10, sequence: 1, phase: "waiting", active: false, waitingSince: 10, latestEvent: "agent_end" }, 10), 20);
  const active = classifyStatus(observeStatus(start, { snapshot: "present", updatedAt: 10, sequence: 1, phase: "active", active: true, activeScope: "tool", activeSince: 5, latestEvent: "tool_execution_start", activityLabel: "bash" }, 10), 20);
  const stalled = classifyStatus(start, 61_000); // no activity snapshot for over a minute
  assert.equal(waiting.kind, "waiting");
  assert.equal(active.kind, "active");
  assert.equal(stalled.kind, "stalled");
  // Working phase: blue even between events; the tool label still shows; a stall turns it red.
  assert.equal(testApi.widgetState(waiting, "working"), "working");
  assert.equal(testApi.widgetRowLabel("working", waiting), " working ");
  assert.equal(testApi.widgetState(active, "working"), "active");
  assert.equal(testApi.widgetState(stalled, "working"), "stalled");
  // Idle phase is grey idle whatever the activity says; other phases ignore a stall.
  for (const snap of [waiting, active, stalled]) {
    assert.equal(testApi.widgetState(snap, "ready"), "idle");
    assert.equal(testApi.widgetState(snap, "review"), "review");
  }
  // No phase (older children): the activity file decides, including stalled.
  assert.equal(testApi.widgetState(stalled), "stalled");
  assert.equal(testApi.widgetState(waiting), "waiting");
});

it("uses one glyph set from the palette in the widget, legend and child card", () => {
  const testApi = (subagentsModule as any).__test__;
  const { PALETTE } = paletteModule;
  assert.deepEqual(Object.fromEntries(Object.entries(PALETTE).map(([phase, swatch]) => [phase, swatch.glyph])),
    { working: "◉", question: "?", review: "●", done: "✓", interrupted: "Ⅱ", failed: "✗", ready: "○" });
  const legend = testApi.legendLines().map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, ""));
  for (const [phase, swatch] of Object.entries(PALETTE)) assert.ok(legend.some((line: string) => line.startsWith(`${swatch.glyph} ${phase}`)), phase);
  assert.equal(testApi.widgetGlyph("active", 0, false), "⠋", "working spins while motion is on");
});

it("reduced motion: the card neither spins nor pulses and starts no timer", async () => {
  const { registerProgress } = await import("../pi-extension/subagents/progress.ts");
  const saved = process.env.PI_FLOCK_REDUCED_MOTION;
  process.env.PI_FLOCK_REDUCED_MOTION = "1";
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const { api } = createMockExtensionApi();
    const handlers = new Map<string, Function>();
    api.on = (key: string, handler: Function) => handlers.set(key, handler);
    const theme = { fg: (_c: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text, inverse: (text: string) => `[${text}]` };
    let renders = 0;
    let widget: any;
    let state: any = { title: "WORKING", glyph: "◉", color: "accent", phase: "working", spinning: true };
    registerProgress(api, () => state, { compact: "always" });
    const ctx = { hasUI: true, sessionManager: { getBranch: () => [] }, ui: { setWidget: (_k: string, f: Function) => { widget = f({ requestRender: () => renders++ }, theme); } } };
    handlers.get("session_start")!({}, ctx);
    const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
    assert.match(strip(widget.render(80)[0]), /^╭ ◉ WORKING ─+╮$/);
    state = { title: "WAITING FOR ANSWER", glyph: "?", color: "warning", phase: "question", attention: true };
    handlers.get("session_start")!({}, ctx);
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
  const { api } = createMockExtensionApi();
  const handlers = new Map<string, Function>();
  api.on = (key: string, handler: Function) => handlers.set(key, handler);
  const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text };
  const tui = { terminal: { rows: 14 }, requestRender() {} };
  let card: string[] = [];
  const recap = "A long saved recap with decisions and evidence. ".repeat(12) + "FINAL MARKER";
  const state = () => ({ title: "IN PROGRESS", color: "accent", objective: "Ship changes" }) as const;
  registerProgress(api, state);
  const ctx = { hasUI: true, sessionManager: { getBranch: () => [{ type: "custom", customType: "ac-recap", timestamp: new Date().toISOString(), data: { text: recap } }] }, ui: {
    setWidget: (_key: string, factory: Function) => { card = factory(tui, theme).render(42); },
    custom: (factory: Function) => new Promise((done) => {
      const view = factory(tui, theme, {}, done);
      assert.doesNotMatch(view.render(42).join(" "), /FINAL MARKER/);
      view.handleInput("\x1b[F");
      assert.match(view.render(42).join(" "), /FINAL MARKER/);
      view.handleInput("\x1b");
    }),
  } };
  handlers.get("session_start")!({}, ctx);
  assert.equal(card.length, 4);
  assert.ok(card.every((line) => visibleWidth(line) === 42));
  assert.doesNotMatch(card.join(" "), /FINAL MARKER/);
  await showProgress(ctx as any, state());
});

it("auto-approves only when opted in and refuses aborted requests", async () => {
  let previews = 0;
  const ctx = { hasUI: true, ui: { custom: async () => { previews++; return "cancel"; } } } as Parameters<typeof approvePane>[0];
  assert.equal(await approvePane(ctx, undefined, "Launch", [], "work"), undefined);
  assert.equal(previews, 1);
  assert.equal(await approvePane(ctx, undefined, "Launch", [], "work", true), "work");
  assert.equal(await approvePane(ctx, AbortSignal.abort(), "Launch", [], "work", true), undefined);
  assert.equal(previews, 1);
});

describe("protocol v2 envelope (P-1)", () => {
  it("moves malformed and non-v2 report files aside so later reports still arrive", async () => {
    const { deliverReports, queueReport } = await import("../pi-extension/subagents/reports.ts");
    const dir = mkdtempSync(join(tmpdir(), "flock-rejected-"));
    try {
      const sessionFile = join(dir, "s.jsonl");
      mkdirSync(`${sessionFile}.reports`, { recursive: true });
      writeFileSync(join(`${sessionFile}.reports`, "0-a.json"), "{not json");
      writeFileSync(join(`${sessionFile}.reports`, "0-b.json"), JSON.stringify({ report: "v1", aborted: false }));
      queueReport(sessionFile, { v: 2, re: "wo-1", state: "report", report: "ok", aborted: false });
      const out: any[] = [];
      deliverReports(sessionFile, (payload) => out.push(payload));
      assert.deepEqual(out.map((p) => p.report), ["ok"]);
      assert.deepEqual(readdirSync(`${sessionFile}.reports`).sort(), ["0-a.json.rejected", "0-b.json.rejected"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses v2 lines and ignores v1 lines (no `v`)", async () => {
    const { parseInboxLine, parseInbox } = await import("../pi-extension/subagents/reports.ts");
    assert.deepEqual(parseInboxLine('{"v":2,"id":"wo-7","kind":"order","text":"do x"}'), { v: 2, id: "wo-7", kind: "order", text: "do x" });
    assert.deepEqual(parseInboxLine('{"v":2,"id":"m-2","kind":"answer","re":"wo-7","text":"v2"}'), { v: 2, id: "m-2", kind: "answer", re: "wo-7", text: "v2" });
    assert.deepEqual(parseInboxLine('{"v":2,"id":"m-3","kind":"cancel","re":"wo-7","text":""}'), { v: 2, id: "m-3", kind: "cancel", re: "wo-7", text: "" });
    assert.equal(parseInboxLine('{"text":"v1 order"}'), null);
    // A cancel needs `re`; unknown kinds are orders; blanks and junk are skipped.
    assert.equal(parseInboxLine('{"v":2,"id":"m-4","kind":"cancel","text":"stop"}'), null);
    assert.equal(parseInboxLine('{"v":2,"kind":"bogus","text":"x"}')?.kind, "order");
    assert.deepEqual(parseInbox('{"v":2,"text":"a"}\n\nnot json\n{"v":2,"text":"  "}\n{"text":"v1"}\n{"v":2,"id":"m-1","kind":"info","text":"b"}\n').map((m) => m.text), ["a", "b"]);
  });
});

describe("protocol v2 child inbox (P-1, P-2, P-3, P-8)", () => {
  const ENV = ["PI_SUBAGENT_SESSION", "PI_SUBAGENT_AUTO_EXIT", "PI_SUBAGENT_NAME", "PI_SUBAGENT_AGENT", "PI_SUBAGENT_ORDER", "PI_SUBAGENT_GOAL", "TMUX_PANE"];
  const cleanup: Array<() => void> = [];
  beforeEach(() => mock.timers.enable({ apis: ["setInterval"] }));
  afterEach(() => {
    for (const fn of cleanup.splice(0)) fn();
    mock.timers.reset();
  });

  async function bootV2Child(opts: { autoExit?: boolean } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "pi-v2-"));
    const sessionFile = join(dir, "child.jsonl");
    const saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
    for (const key of ENV) delete process.env[key];
    process.env.PI_SUBAGENT_SESSION = sessionFile;
    process.env.PI_SUBAGENT_NAME = "svc";
    process.env.PI_SUBAGENT_ORDER = "wo-1";
    if (opts.autoExit) process.env.PI_SUBAGENT_AUTO_EXIT = "1";
    const handlers = new Map<string, Function[]>();
    const tools = new Map<string, any>();
    const userMessages: Array<{ text: string; deliverAs?: string }> = [];
    const infos: Array<{ message: any; options: any }> = [];
    let running = false;
    let aborts = 0;
    const ctx = {
      hasUI: false, isIdle: () => !running, abort: () => { aborts++; },
      sessionManager: { getBranch: () => [] }, ui: { setWidget() {}, setStatus() {} }, shutdown() {},
    };
    const fire = (event: string, payload: any = {}) => { for (const fn of handlers.get(event) ?? []) fn(payload, ctx); };
    const mod = await import("../pi-extension/subagents/subagent-done.ts");
    mod.default({
      on: (event: string, fn: Function) => handlers.set(event, [...(handlers.get(event) ?? []), fn]),
      registerShortcut() {}, registerCommand() {}, registerMessageRenderer() {},
      registerTool: (tool: any) => tools.set(tool.name, tool),
      getAllTools: () => [],
      sendUserMessage: (text: string, options?: any) => userMessages.push({ text, deliverAs: options?.deliverAs }),
      sendMessage: (message: any, options: any) => infos.push({ message, options }),
    } as any);
    fire("session_start");
    cleanup.push(() => {
      fire("session_shutdown");
      for (const key of ENV) restoreEnvVar(key, saved[key]);
      rmSync(dir, { recursive: true, force: true });
    });
    const { deliverReports } = await import("../pi-extension/subagents/reports.ts");
    const start = (text: string) => {
      fire("input", { text, source: "extension" });
      running = true;
      fire("agent_start");
    };
    const end = (reply: string, stopReason = "stop") => {
      running = false;
      fire("agent_end", { messages: [{ role: "assistant", stopReason, content: [{ type: "text", text: reply }] }] });
    };
    return {
      sessionFile, userMessages, infos, start, end, tools,
      input: (text: string, source: string) => fire("input", { text, source }),
      fire,
      aborts: () => aborts,
      /** Run the last message the child submitted as a turn. */
      run: (reply: string) => { start(userMessages.at(-1)!.text); end(reply); },
      tick: () => mock.timers.tick(500),
      send: (message: object) => writeFileSync(`${sessionFile}.inbox`, JSON.stringify({ v: 2, ...message }) + "\n", { flag: "a" }),
      ask: (question: string) => tools.get("ask_question").execute("q", { question }, undefined, undefined, ctx),
      reports: () => {
        const out: any[] = [];
        deliverReports(sessionFile, (payload) => out.push(payload));
        return out;
      },
    };
  }

  it("acks and reports the spawn order, then runs two queued orders as two turns with two reports", async () => {
    const child = await bootV2Child();
    child.start("task");
    child.end("Status: done (task)");
    child.send({ id: "wo-2", kind: "order", text: "Goal: two" });
    child.send({ id: "wo-3", kind: "order", text: "Goal: three" });
    child.tick();
    assert.deepEqual(child.userMessages, [{ text: "[orchestrator order wo-2]\nGoal: two", deliverAs: "followUp" }]);
    assert.match(readFileSync(`${child.sessionFile}.inbox`, "utf8"), /wo-3/, "the next order waits in the inbox");
    child.start(child.userMessages[0].text);
    child.tick(); // running: no second order mid-turn
    assert.equal(child.userMessages.length, 1);
    child.end("Status: done (two)");
    child.tick();
    assert.equal(child.userMessages[1].text, "[orchestrator order wo-3]\nGoal: three");
    child.run("Status: done (three)");
    child.tick();
    assert.equal(child.userMessages.length, 2);
    assert.deepEqual(child.reports(), [
      { v: 2, re: "wo-1", state: "accepted" },
      { v: 2, re: "wo-1", state: "report", report: "Status: done (task)", aborted: false, fields: { status: "done" } },
      { v: 2, re: "wo-2", state: "accepted" },
      { v: 2, re: "wo-2", state: "report", report: "Status: done (two)", aborted: false, fields: { status: "done" } },
      { v: 2, re: "wo-3", state: "accepted" },
      { v: 2, re: "wo-3", state: "report", report: "Status: done (three)", aborted: false, fields: { status: "done" } },
    ]);
  });

  it("delivers info as a nextTurn message with no turn and no report, even mid-run", async () => {
    const child = await bootV2Child();
    child.start("task");
    child.send({ id: "m-1", kind: "info", text: "fyi: api moved" });
    child.tick();
    child.end("Status: done");
    child.reports();
    child.send({ id: "m-2", kind: "info", text: "fyi: idle" });
    child.tick();
    assert.deepEqual(child.infos.map(({ message, options }) => [message.customType, message.content, message.display, options]), [
      ["orchestrator_info", "[orchestrator info m-1]\nfyi: api moved", true, { deliverAs: "nextTurn" }],
      ["orchestrator_info", "[orchestrator info m-2]\nfyi: idle", true, { deliverAs: "nextTurn" }],
    ]);
    assert.deepEqual(child.userMessages, []);
    assert.deepEqual(child.reports(), []);
  });

  it("continues the current order with an answer and sends one report for it", async () => {
    const child = await bootV2Child();
    child.start("task");
    await child.ask("v1 or v2?");
    child.end("Asked.");
    child.send({ id: "m-1", kind: "answer", re: "wo-1", text: "v2" });
    child.tick();
    assert.deepEqual(child.userMessages, [{ text: "[orchestrator answer re wo-1]\nv2", deliverAs: "followUp" }]);
    child.run("Status: done");
    // Mid-run answers are steered into the run.
    child.start("[orchestrator order wo-2]\nnext");
    child.send({ id: "m-2", kind: "answer", text: "also v3" });
    child.tick();
    assert.deepEqual(child.userMessages[1], { text: "[orchestrator answer]\nalso v3", deliverAs: "steer" });
    child.end("Status: done (two)");
    assert.deepEqual(child.reports().filter((r) => r.state === "report").map(({ re, report }) => [re, report]), [["wo-1", "Status: done"], [undefined, "Status: done (two)"]]);
  });

  it("cancels the running order, a queued order, and ignores an unknown one", async () => {
    const child = await bootV2Child();
    child.start("task");
    child.send({ id: "m-1", kind: "cancel", re: "wo-1", text: "" });
    child.tick();
    assert.equal(child.aborts(), 1);
    child.end("Stopped midway", "aborted");
    assert.deepEqual(child.reports().at(-1), { v: 2, re: "wo-1", state: "report", status: "cancelled", report: "Stopped midway", aborted: true, fields: { status: "cancelled" } });

    child.send({ id: "wo-2", kind: "order", text: "two" });
    child.tick();
    child.start(child.userMessages[0].text);
    child.send({ id: "wo-3", kind: "order", text: "three" });
    child.send({ id: "m-2", kind: "cancel", re: "wo-3", text: "" });
    child.send({ id: "m-3", kind: "cancel", re: "wo-9", text: "" });
    child.tick();
    assert.equal(child.aborts(), 1);
    assert.ok(!existsSync(`${child.sessionFile}.inbox`), "the cancelled order left the queue");
    assert.deepEqual(child.reports().map(({ re, state, status }) => [re, state, status]), [
      ["wo-2", "accepted", undefined],
      ["wo-3", "report", "cancelled"],
      ["wo-9", "report", "unknown-order"],
    ]);
    child.end("Status: done (two)");
    child.tick();
    assert.equal(child.userMessages.length, 1, "wo-3 never runs");
    assert.deepEqual(child.reports().map(({ re, status }) => [re, status]), [["wo-2", undefined]]);
  });

  it("auto-exit children take orders any time and only ack them", async () => {
    const child = await bootV2Child({ autoExit: true });
    child.start("task");
    child.send({ id: "wo-2", kind: "order", text: "more" });
    child.tick();
    assert.deepEqual(child.userMessages, [{ text: "[orchestrator order wo-2]\nmore", deliverAs: "followUp" }]);
    child.end("done");
    assert.deepEqual(child.reports(), [{ v: 2, re: "wo-1", state: "accepted" }, { v: 2, re: "wo-2", state: "accepted" }]);
  });

  it("queues one display-only takeover per open order when the human types in the pane (P-10)", async () => {
    const child = await bootV2Child();
    child.start("task");
    const human = (text: string) => child.input(text, "interactive");
    human("actually, use v3");
    human("and rename it");
    child.end("Status: done");
    human("my own turn after the report");
    assert.deepEqual(child.reports(), [
      { v: 2, re: "wo-1", state: "accepted" },
      { v: 2, re: "wo-1", state: "takeover", report: "User took over during wo-1" },
      { v: 2, re: "wo-1", state: "report", report: "Status: done", aborted: false, fields: { status: "done" } },
    ]);
  });

  it("counts a human answer to a pending question as a takeover and still reports the order (P-10, B3)", async () => {
    const child = await bootV2Child();
    child.start("task");
    void child.ask("Which API?");
    child.end("Asked.");
    child.input("v2", "interactive");
    child.fire("agent_start");
    child.end("Status: done");
    assert.deepEqual(child.reports().map(({ re, state }) => [re, state]), [
      ["wo-1", "accepted"], ["wo-1", "takeover"], ["wo-1", "report"],
    ]);
  });

  it("numbers questions q-N per session, links them to the open order, and continues the counter after a restart (P-6)", async () => {
    const { deliverQuestions } = await import("../pi-extension/subagents/reports.ts");
    const { nextQuestionId } = await import("../pi-extension/subagents/subagent-done.ts");
    const child = await bootV2Child();
    child.start("task");
    const out = await child.ask("v1 or v2?");
    assert.match(out.content[0].text, /^Question q-1 sent to the orchestrator\./);
    assert.deepEqual(out.details, { id: "q-1", re: "wo-1", audience: "orchestrator", question: "v1 or v2?" });
    await child.tools.get("ask_question").execute("q", { question: "Ship it?", audience: "user" }, undefined, undefined, {});
    const asked: any[] = [];
    deliverQuestions(child.sessionFile, (q) => asked.push(q));
    assert.deepEqual(asked, [
      { v: 2, id: "q-1", re: "wo-1", audience: "orchestrator", name: "svc", agent: "", question: "v1 or v2?" },
      { v: 2, id: "q-2", re: "wo-1", audience: "user", name: "svc", agent: "", question: "Ship it?" },
    ]);
    // A restarted child reads the counter from `${session}.questions.json`.
    assert.equal(nextQuestionId(child.sessionFile), "q-3");
    writeFileSync(`${child.sessionFile}.questions.json`, "{broken");
    assert.equal(nextQuestionId(child.sessionFile), "q-1", "a corrupt counter file restarts at q-1");
    // Choices travel in the payload: trimmed, blank labels dropped, max 6.
    const options = [{ label: " dev ", description: " fast " }, { label: " " }, ...["a", "b", "c", "d", "e", "f"].map((label) => ({ label }))];
    await child.tools.get("ask_question").execute("q", { question: "Where?", audience: "user", options, multiSelect: true }, undefined, undefined, {});
    await child.tools.get("ask_question").execute("q", { question: "Free?", audience: "user", options: [], multiSelect: true }, undefined, undefined, {});
    asked.length = 0;
    deliverQuestions(child.sessionFile, (q) => asked.push(q));
    assert.deepEqual(asked[0].options, [{ label: "dev", description: "fast" }, ...["a", "b", "c", "d", "e"].map((label) => ({ label }))]);
    assert.equal(asked[0].multiSelect, true);
    assert.ok(!("options" in asked[1]) && !("multiSelect" in asked[1]), "no options, no multiSelect");
  });

  it("stays on question until every pending question is answered by id (P-6)", async () => {
    const child = await bootV2Child();
    child.start("task");
    await child.ask("first?");
    await child.ask("second?");
    child.end("Asked twice.");
    child.send({ id: "m-1", kind: "answer", re: "q-1", text: "one" });
    child.tick();
    assert.equal(child.userMessages[0].text, "[orchestrator answer re q-1]\none");
    child.run("Still need q-2.");
    assert.deepEqual(child.reports().filter((r) => r.state === "report"), [], "q-2 still pending: no report yet");
    child.send({ id: "m-2", kind: "answer", re: "q-2", text: "two" });
    child.tick();
    child.run("Status: done");
    assert.deepEqual(child.reports().filter((r) => r.state === "report").map(({ re, fields }) => [re, fields]), [["wo-1", { status: "done" }]]);
  });

  it("clears pending questions by id, or all of them for an untagged answer or other input (P-6)", async () => {
    const { remainingQuestions } = await import("../pi-extension/subagents/subagent-done.ts");
    const pending = new Set(["q-1", "q-2", "q-3"]);
    assert.deepEqual([...remainingQuestions("[orchestrator answer re q-2]\nx", true, pending)], ["q-1", "q-3"]);
    assert.deepEqual([...remainingQuestions("[orchestrator answer re q-1]\nx\n\n[orchestrator answer re q-3]\ny", true, pending)], ["q-2"]);
    assert.deepEqual([...remainingQuestions("[orchestrator answer]\nx", true, pending)], []);
    assert.deepEqual([...remainingQuestions("[orchestrator answer re wo-1]\nx", true, pending)], [], "re naming an order answers everything");
    assert.deepEqual([...remainingQuestions("[orchestrator order wo-2]\nx", true, pending)], []);
    assert.deepEqual([...remainingQuestions("[orchestrator answer re q-2]\nx", false, pending)], [], "human input answers everything");
  });

  it("parses report fields from the repo format (P-7)", async () => {
    const { parseReportFields } = await import("../pi-extension/subagents/subagent-done.ts");
    assert.deepEqual(parseReportFields([
      "Status: done",
      "Changes: x.ts",
      "Contract changes: none",
      "Verification: npm test",
      "Branch/commit: pi-intent/proto-qr-b87a2e76 @ 1a2b3c4d",
      "Open questions: n/a",
    ].join("\n")), { status: "done", branch: "pi-intent/proto-qr-b87a2e76", commit: "1a2b3c4d" });
    // "none." or "n/a (…)" followed by more words still means none (live smoke test).
    assert.deepEqual(parseReportFields([
      "Status: done",
      "Branch/commit: n/a (read-only)",
      "Open questions: none. If you want an actual summary, send a valid name.",
    ].join("\n")), { status: "done" });
    // Bold labels, bullets, multi-line values up to the next label.
    assert.deepEqual(parseReportFields([
      "Summary first.",
      "",
      "- **Status:** Partial",
      "- **Contract changes**:",
      "  - `GET /v2/odds` adds `market`",
      "  - event `odds.updated` v3",
      "- **Verification:** ok",
      "* **Branch/commit:** `feature/ABC-1`, uncommitted",
      "> **Open questions:** Should v1 stay?",
      "  Who owns the topic?",
      "",
      "Thanks!",
    ].join("\n")), {
      status: "partial",
      contractChanges: "- `GET /v2/odds` adds `market`\n  - event `odds.updated` v3",
      branch: "feature/ABC-1",
      openQuestions: "Should v1 stay?\n  Who owns the topic?",
    });
    assert.deepEqual(parseReportFields("**Status: blocked**\nBranch/commit: commit abc1234 on main\nOpen questions: **None**"), { status: "blocked", branch: "main", commit: "abc1234" });
    assert.deepEqual(parseReportFields("```\nStatus: done | blocked | partial\nContract changes: none\n```"), { status: "done" });
    assert.deepEqual(parseReportFields("All good, nothing to add."), { status: "unknown" });
    assert.deepEqual(parseReportFields("Status: done-ish"), { status: "unknown" });
  });

  it("adds parsed fields to the terminal report and drives the done phase from fields.status (P-7)", async () => {
    const child = await bootV2Child();
    child.start("task");
    child.end("**Status:** done\nContract changes: `POST /x` now returns 201\nBranch/commit: feat/a@abcdef1\nOpen questions: none");
    assert.deepEqual(child.reports().at(-1).fields, { status: "done", contractChanges: "`POST /x` now returns 201", branch: "feat/a", commit: "abcdef1" });
    child.send({ id: "wo-2", kind: "order", text: "two" });
    child.tick();
    child.start(child.userMessages[0].text);
    child.end("Oops", "error");
    assert.deepEqual(child.reports().at(-1).fields, { status: "failed" }, "a provider error with no Status line reads failed");
  });
});

describe("protocol v2 parent order tracking (P-1, P-2)", () => {
  const testApi = (subagentsModule as any).__test__;
  const runningMap = testApi.runningSubagents as Map<string, any>;
  const makeChild = (dir: string, overrides: Record<string, unknown> = {}) => ({
    id: "c1", name: "api", task: "", surface: "pane-7", startTime: 0, interactive: true, persistent: true,
    sessionFile: join(dir, "api.jsonl"), registryDir: join(dir, "artifacts"),
    statusState: createStatusState({ startTimeMs: 0 }),
    ...overrides,
  });

  it("assigns per-child wo-N / m-N ids that survive a reload", async () => {
    const { registerName } = await import("../pi-extension/subagents/session.ts");
    const dir = mkdtempSync(join(tmpdir(), "pi-v2-ids-"));
    try {
      const child = makeChild(dir);
      registerName(child.registryDir, "api", { sessionFile: child.sessionFile, sessionId: null, lastOrder: 1 });
      runningMap.clear();
      runningMap.set("c1", child);
      const order = testApi.handleSubagentSteer({ name: "api", message: "Goal: x" });
      assert.match(order.content[0].text, /^Order wo-2 queued for "api"\./);
      assert.match(testApi.handleSubagentSteer({ name: "api", message: "fyi", kind: "info" }).content[0].text, /^Info m-1 queued for "api"\./);
      assert.match(testApi.handleSubagentSteer({ name: "api", message: "v2", kind: "answer", re: "wo-2" }).content[0].text, /^Answer m-2 re wo-2 queued/);
      assert.match(testApi.handleSubagentSteer({ name: "api", message: "", kind: "cancel" }).content[0].text, /`re` is required/);
      const lines = readFileSync(`${child.sessionFile}.inbox`, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      assert.deepEqual(lines, [
        { v: 2, id: "wo-2", kind: "order", text: "Goal: x" },
        { v: 2, id: "m-1", kind: "info", text: "fyi" },
        { v: 2, id: "m-2", kind: "answer", re: "wo-2", text: "v2" },
      ]);

      // Reload: fresh module state, same registry and orders file.
      runningMap.clear();
      const reloaded = makeChild(dir);
      runningMap.set("c1", reloaded);
      assert.match(testApi.handleSubagentSteer({ name: "api", message: "again" }).content[0].text, /^Order wo-3 /);
      assert.match(testApi.handleSubagentSteer({ name: "api", message: "x", kind: "cancel", re: "wo-3" }).content[0].text, /^Cancel m-3 for wo-3 /);
      assert.deepEqual([...testApi.childOrders(makeChild(dir))], [["wo-2", "queued"], ["wo-3", "queued"]]);
    } finally {
      runningMap.clear();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applies acks silently and sends terminal reports tagged with their order", async () => {
    const { queueReport } = await import("../pi-extension/subagents/reports.ts");
    const dir = mkdtempSync(join(tmpdir(), "pi-v2-acks-"));
    const { api, sentMessages } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    try {
      const child = makeChild(dir);
      testApi.setOrderState(child, "wo-1", "queued");
      testApi.setOrderState(child, "wo-2", "queued");
      testApi.setOrderState(child, "wo-3", "queued");
      queueReport(child.sessionFile, { v: 2, re: "wo-1", state: "accepted" });
      testApi.deliverPendingReport(child);
      assert.deepEqual(sentMessages, [], "acks never message the orchestrator");
      assert.equal(testApi.openOrdersLabel(child), "wo-1 +2 queued");

      queueReport(child.sessionFile, { v: 2, re: "wo-1", state: "report", report: "Status: done", aborted: false });
      queueReport(child.sessionFile, { v: 2, re: "wo-2", state: "report", status: "cancelled", report: "Cancelled.", aborted: false });
      queueReport(child.sessionFile, { v: 2, state: "report", report: "no order", aborted: false });
      testApi.deliverPendingReport(child);
      assert.deepEqual(sentMessages.map(({ message }) => message.content), [
        `Sub-agent "api" reports on wo-1:\n\nStatus: done`,
        `Sub-agent "api" reports on wo-2 (cancelled):\n\nCancelled.`,
        `Sub-agent "api" reports:\n\nno order`,
      ]);
      assert.deepEqual(sentMessages.map(({ message }) => [message.customType, message.details.re, message.details.status]), [
        ["subagent_report", "wo-1", undefined], ["subagent_report", "wo-2", "cancelled"], ["subagent_report", undefined, undefined],
      ]);
      assert.deepEqual(sentMessages[0].options, { triggerTurn: true, deliverAs: "steer" });
      assert.deepEqual(Object.fromEntries(testApi.childOrders(makeChild(dir))), { "wo-1": "reported", "wo-2": "cancelled", "wo-3": "queued" });
      assert.equal(testApi.openOrdersLabel(child), "+1 queued");
      assert.match(testApi.renderFlockPanelLines([child], 120).join("\n"), /api.*\+1 queued/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("closes with ONE message listing unreported orders and undelivered inbox lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-v2-close-"));
    runningMap.clear();
    try {
      const child = makeChild(dir);
      runningMap.set("c1", child);
      testApi.setOrderState(child, "wo-1", "reported");
      testApi.setOrderState(child, "wo-2", "accepted");
      testApi.handleSubagentSteer({ name: "api", message: "Goal: three" }); // wo-1 by in-memory counter (no registry entry)
      const quiet = testApi.userClosedNote(child, { name: "api", task: "", summary: "", exitCode: 0, elapsed: 5 });
      const note = testApi.closeNote(child, quiet, 7);
      assert.equal(note.message.customType, "subagent_undelivered");
      assert.deepEqual(note.options, { triggerTurn: true, deliverAs: "steer" });
      assert.match(note.message.content, /^Sub-agent "api" closed by the user with open work\./);
      assert.match(note.message.content, /Orders accepted but never reported:\n- wo-2 \(accepted\)/);
      assert.match(note.message.content, /1 undelivered message\(s\):\n\n1\. \[orchestrator order wo-1\] Goal: three/);
      assert.deepEqual(note.message.details.openOrders, ["wo-2 (accepted)"]);
      assert.equal(testApi.openOrdersLabel(child), "", "the close message is every open order's terminal reply");
      // Nothing left: a second close is the quiet note again.
      assert.equal(testApi.closeNote(child, quiet), quiet);
    } finally {
      runningMap.clear();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("shows a late report on an order a close note already closed without waking the lead (B11)", async () => {
    const { queueReport } = await import("../pi-extension/subagents/reports.ts");
    const dir = mkdtempSync(join(tmpdir(), "pi-v2-late-"));
    const { api, sentMessages } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    try {
      const child = makeChild(dir);
      testApi.setOrderState(child, "wo-1", "accepted");
      const quiet = testApi.userClosedNote(child, { name: "api", task: "", summary: "", exitCode: 0, elapsed: 5 });
      assert.deepEqual(testApi.closeNote(child, quiet, 7).message.details.openOrders, ["wo-1 (accepted)"]);

      // Reopened: the aborted wo-1 report queued as the pane died arrives, then wo-2 reports normally.
      const reopened = makeChild(dir);
      testApi.setOrderState(reopened, "wo-2", "accepted");
      queueReport(reopened.sessionFile, { v: 2, re: "wo-1", state: "report", report: "half done", aborted: true });
      queueReport(reopened.sessionFile, { v: 2, re: "wo-2", state: "report", report: "Status: done", aborted: false });
      testApi.deliverPendingReport(reopened);
      assert.deepEqual(sentMessages.map(({ message, options }) => [message.details.re, message.details.late, options.triggerTurn]), [
        ["wo-1", true, false], ["wo-2", undefined, true],
      ]);
      assert.match(sentMessages[0].message.content, /late report on wo-1 \(aborted\), ignored: wo-1 is already closed\.\n\nhalf done$/);
      assert.equal(reopened.lastReport.re, "wo-2", "a late report never replaces the latest one");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats an auto-exit child's final result as the reply to all its open orders", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-v2-auto-"));
    try {
      const child = makeChild(dir, { persistent: false });
      testApi.setOrderState(child, "wo-1", "accepted");
      testApi.setOrderState(child, "wo-2", "accepted");
      const result = { message: { customType: "subagent_result", content: "done", display: true }, options: { triggerTurn: true, deliverAs: "steer" } };
      assert.equal(testApi.closeNote(child, result), result);
      assert.deepEqual(Object.fromEntries(testApi.childOrders(makeChild(dir))), { "wo-1": "reported", "wo-2": "reported" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("protocol nudges (P-9, P-10)", () => {
  const testApi = (subagentsModule as any).__test__;
  const runningMap = testApi.runningSubagents as Map<string, any>;
  const MIN = 60_000;
  const config = { questionMs: 10 * MIN, orderMs: 15 * MIN };
  const makeChild = (dir: string) => ({
    id: "c1", name: "api", task: "", surface: "%7", startTime: 0, interactive: true, persistent: true,
    sessionFile: join(dir, "api.jsonl"), statusState: createStatusState({ startTimeMs: 0 }),
  });

  it("reads reminder thresholds from env with 10/15 min defaults", async () => {
    const { loadReminderConfig } = await import("../pi-extension/subagents/reminders.ts");
    assert.deepEqual(loadReminderConfig({}), config);
    assert.deepEqual(loadReminderConfig({ PI_FLOCK_QUESTION_REMIND_MS: "1000", PI_FLOCK_ORDER_REMIND_MS: "2000" }), { questionMs: 1000, orderMs: 2000 });
    assert.deepEqual(loadReminderConfig({ PI_FLOCK_QUESTION_REMIND_MS: "x", PI_FLOCK_ORDER_REMIND_MS: "-5" }), config);
  });

  it("reminds once about an unanswered question and re-arms after the phase changes", async () => {
    const { dueReminders } = await import("../pi-extension/subagents/reminders.ts");
    const clocks = new Map();
    const asking = { name: "api", phase: "question", order: "wo-7" };
    assert.deepEqual(dueReminders(clocks, asking, 0, config), []);
    assert.deepEqual(dueReminders(clocks, asking, 9 * MIN, config), []);
    assert.deepEqual(dueReminders(clocks, asking, 12 * MIN, config), ['Reminder: "api" has waited 12m for an answer (re wo-7).']);
    assert.deepEqual(dueReminders(clocks, asking, 30 * MIN, config), [], "once only");
    dueReminders(clocks, { ...asking, phase: "working" }, 31 * MIN, config);
    assert.deepEqual(dueReminders(clocks, asking, 32 * MIN, config), []);
    assert.deepEqual(dueReminders(clocks, asking, 42 * MIN, config), ['Reminder: "api" has waited 10m for an answer (re wo-7).']);
  });

  it("reminds once per unanswered q-N and drops answered questions (P-6, P-9)", async () => {
    const { dueReminders } = await import("../pi-extension/subagents/reminders.ts");
    const clocks = new Map();
    const asking = { name: "api", phase: "question", order: "wo-7", questions: [{ id: "q-1", re: "wo-7" }] };
    dueReminders(clocks, asking, 0, config);
    const both = { ...asking, questions: [...asking.questions, { id: "q-2", re: "wo-7" }] };
    assert.deepEqual(dueReminders(clocks, both, 5 * MIN, config), []);
    assert.deepEqual(dueReminders(clocks, both, 10 * MIN, config), ['Reminder: "api" has waited 10m for an answer to q-1 (re wo-7).']);
    assert.deepEqual(dueReminders(clocks, both, 15 * MIN, config), ['Reminder: "api" has waited 10m for an answer to q-2 (re wo-7).']);
    assert.deepEqual(dueReminders(clocks, { ...asking, questions: [{ id: "q-2", re: "wo-7" }] }, 16 * MIN, config), []);
    assert.deepEqual([...clocks.keys()], ["question:q-2"], "the answered question's clock is dropped");
  });

  it("tracks delivered question ids per child and settles them with answers (P-6, P-9)", async () => {
    const { queueQuestion } = await import("../pi-extension/subagents/reports.ts");
    const dir = mkdtempSync(join(tmpdir(), "pi-nudge-q-"));
    const bin = mkdtempSync(join(tmpdir(), "fake-tmux-"));
    writeFileSync(join(bin, "tmux"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const prev = { path: process.env.PATH, pane: process.env.TMUX_PANE };
    process.env.PATH = `${bin}:${prev.path}`;
    delete process.env.TMUX_PANE;
    const { api, sentMessages } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    try {
      const child = { ...makeChild(dir), surface: "%pi-test-nudge-q", registryDir: join(dir, "artifacts") };
      runningMap.clear();
      runningMap.set("c1", child);
      queueQuestion(child.sessionFile, { v: 2, id: "q-1", re: "wo-7", audience: "orchestrator", name: "api", agent: "", question: "a?" });
      queueQuestion(child.sessionFile, { v: 2, id: "q-2", re: "wo-7", audience: "orchestrator", name: "api", agent: "", question: "b?" });
      testApi.deliverPendingQuestion(child);
      assert.deepEqual([...child.questions.keys()], ["q-1", "q-2"]);
      testApi.handleSubagentSteer({ name: "api", message: "a", kind: "answer", re: "q-1" });
      assert.deepEqual([...child.questions.keys()], ["q-2"]);
      sentMessages.length = 0;
      const phases = new Map([["%pi-test-nudge-q", "question"]]);
      testApi.sendDueReminders(api, 0, phases, config);
      testApi.sendDueReminders(api, 10 * MIN, phases, config);
      assert.deepEqual(sentMessages.map(({ message }) => message.content), ['Reminder: "api" has waited 10m for an answer to q-2 (re wo-7).']);
      testApi.handleSubagentSteer({ name: "api", message: "all", kind: "answer" });
      assert.equal(child.questions.size, 0, "an answer without re settles every question");
    } finally {
      runningMap.clear();
      process.env.PATH = prev.path;
      restoreEnvVar("TMUX_PANE", prev.pane);
      rmSync(dir, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("reminds once about an open order only while the child is idle", async () => {
    const { dueReminders } = await import("../pi-extension/subagents/reminders.ts");
    const clocks = new Map();
    const line = 'Reminder: "api" is idle with order wo-7 open and no report. Check its pane or send a follow-up.';
    assert.deepEqual(dueReminders(clocks, { name: "api", phase: "working", order: "wo-7" }, 0, config), []);
    assert.deepEqual(dueReminders(clocks, { name: "api", phase: "working", order: "wo-7" }, 60 * MIN, config), [], "working is not idle");
    assert.deepEqual(dueReminders(clocks, { name: "api", phase: "review", order: "wo-7" }, 61 * MIN, config), []);
    assert.deepEqual(dueReminders(clocks, { name: "api", phase: "review", order: "wo-7" }, 76 * MIN, config), [line]);
    assert.deepEqual(dueReminders(clocks, { name: "api", phase: "review", order: "wo-7" }, 99 * MIN, config), [], "once only");
    assert.deepEqual(dueReminders(new Map(), { name: "api", phase: "ready" }, 0, config), []);
    const noOrder = new Map();
    dueReminders(noOrder, { name: "api", phase: "ready" }, 0, config);
    assert.deepEqual(dueReminders(noOrder, { name: "api", phase: "ready" }, 99 * MIN, config), [], "no open order, no reminder");
  });

  it("steers reminders from open orders and pane phases, and marks the widget row", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-nudge-"));
    const { api, sentMessages } = createMockExtensionApi();
    try {
      const child = makeChild(dir);
      testApi.setOrderState(child, "wo-7", "accepted");
      runningMap.clear();
      runningMap.set("c1", child);
      const phases = new Map([["%7", "question"]]);
      testApi.sendDueReminders(api, 0, phases, config);
      testApi.sendDueReminders(api, 12 * MIN, phases, config);
      testApi.sendDueReminders(api, 13 * MIN, phases, config);
      assert.equal(sentMessages.length, 1);
      assert.equal(sentMessages[0].message.customType, "subagent_status");
      assert.equal(sentMessages[0].message.content, 'Reminder: "api" has waited 12m for an answer (re wo-7).');
      assert.deepEqual(sentMessages[0].options, { triggerTurn: true, deliverAs: "steer" });
      assert.match(testApi.renderFlockPanelLines([child], 120, phases).join("\n"), /api\x1b\[0m ⏰/);
      testApi.setOrderState(child, "wo-7", "reported");
      testApi.sendDueReminders(api, 14 * MIN, new Map([["%7", "done"]]), config);
      assert.doesNotMatch(testApi.renderFlockPanelLines([child], 120).join("\n"), /⏰/);
    } finally {
      runningMap.clear();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("shows a takeover as a dim display-only message that keeps the order open", async () => {
    const { queueReport } = await import("../pi-extension/subagents/reports.ts");
    const dir = mkdtempSync(join(tmpdir(), "pi-takeover-"));
    const { api, sentMessages, registeredMessageRenderers } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    try {
      const child = makeChild(dir);
      testApi.setOrderState(child, "wo-7", "accepted");
      queueReport(child.sessionFile, { v: 2, re: "wo-7", state: "takeover", report: "User took over during wo-7" });
      testApi.deliverPendingReport(child);
      assert.equal(sentMessages.length, 1);
      assert.equal(sentMessages[0].message.customType, "subagent_takeover");
      assert.equal(sentMessages[0].message.content, 'Sub-agent "api": User took over during wo-7');
      assert.deepEqual(sentMessages[0].options, { triggerTurn: false });
      assert.equal(testApi.openOrdersLabel(child), "wo-7");
      const renderer = registeredMessageRenderers.find(({ name }) => name === "subagent_takeover").renderer;
      const theme = { fg: (color: string, text: string) => `<${color}>${text}` };
      assert.ok(renderer(sentMessages[0].message, {}, theme).render(80).join("").startsWith(`${paletteModule.PALETTE.ready.ansi}  ↪ Sub-agent "api": User took over during wo-7`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("protocol v2 questions and reports at the parent (P-6, P-7)", () => {
  const testApi = (subagentsModule as any).__test__;
  const theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t, inverse: (t: string) => t };
  const plain = (lines: string[]) => lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  const makeChild = (dir: string) => ({
    id: "c1", name: "api", agent: "repo", task: "", surface: "%pi-test-qr", startTime: Date.now(), interactive: true, persistent: true,
    sessionFile: join(dir, "api.jsonl"), registryDir: join(dir, "artifacts"),
    statusState: createStatusState({ startTimeMs: 0 }),
  });

  /** Fake tmux and no TMUX_PANE, so attention flags never touch the developer's real panes. */
  function withFakeTmux(run: (dir: string) => Promise<void> | void) {
    return async () => {
      const dir = mkdtempSync(join(tmpdir(), "pi-qr-"));
      writeFileSync(join(dir, "tmux"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const prev = { path: process.env.PATH, pane: process.env.TMUX_PANE };
      process.env.PATH = `${dir}:${prev.path}`;
      delete process.env.TMUX_PANE;
      try {
        await run(dir);
      } finally {
        process.env.PATH = prev.path;
        restoreEnvVar("TMUX_PANE", prev.pane);
        rmSync(dir, { recursive: true, force: true });
      }
    };
  }

  it("delivers questions with id, order and audience; user questions tell the orchestrator to ask the user", withFakeTmux(async (dir) => {
    const { queueQuestion } = await import("../pi-extension/subagents/reports.ts");
    // A headless child routes the user's question here, so the lead model asks the user.
    {
      const { api, sentMessages, registeredMessageRenderers } = createMockExtensionApi();
      const handlers = new Map<string, Function>();
      api.on = (event: string, fn: Function) => handlers.set(event, fn);
      (subagentsModule as any).default(api);
      const notes: string[] = [];
      handlers.get("session_start")!({}, { hasUI: true, sessionManager: { getBranch: () => [] },
        ui: { setStatus() {}, setWidget() {}, notify: (text: string, level: string) => notes.push(`${level}: ${text}`) } });
      const child = makeChild(dir);
      queueQuestion(child.sessionFile, { v: 2, id: "q-3", re: "wo-7", audience: "user", name: "api", agent: "repo", question: "Ship on\nFriday?" });
      queueQuestion(child.sessionFile, { v: 2, id: "q-4", audience: "orchestrator", name: "api", agent: "repo", question: "Which port?" });
      testApi.deliverPendingQuestion(child);
      // The user hears about their question once, with where to answer it; lead questions stay with the lead.
      assert.deepEqual(notes, ["warning: api asks you: Ship on Friday? — /flock then a, or answer in its pane"]);
      queueQuestion(child.sessionFile, { v: 2, id: "q-3", re: "wo-7", audience: "user", name: "api", agent: "repo", question: "Ship on\nFriday?" });
      testApi.deliverPendingQuestion(child);
      assert.equal(notes.length, 1, "a re-delivered q-3 does not notify again");
      sentMessages.splice(2);
      const [user, orch] = sentMessages.map(({ message }) => message);
      assert.match(user.content, /^Sub-agent "api" asks q-3 \(re wo-7\) \(\d+s\):\n\nShip on\nFriday\?/);
      assert.match(user.content, /The child asked for the USER's decision: ask the user \(ask_user_question\) and relay the answer; do not answer yourself\./);
      assert.match(user.content, /subagent_message\(\{ name: "api", kind: "answer", re: "q-3", message: "…" \}\)/);
      assert.deepEqual([user.details.id, user.details.re, user.details.audience], ["q-3", "wo-7", "user"]);
      assert.match(orch.content, /^Sub-agent "api" asks q-4 \(/);
      assert.doesNotMatch(orch.content, /USER's decision/);

      const { renderer } = registeredMessageRenderers.find((entry: any) => entry.name === "subagent_question");
      const userRaw = renderer(user, { expanded: true }, theme).render(120).join("\n");
      const userBox = plain([userRaw]);
      assert.match(userBox, /asks q-3 re wo-7 → user  YOU /);
      const amber = paletteModule.PALETTE.question.ansi;
      assert.ok(userRaw.includes(`${amber}?`) && userRaw.includes(`${amber} YOU `), "question icon and YOU tag are question amber");
      assert.match(userBox, /re: "q-3"/);
      assert.doesNotMatch(plain(renderer(orch, { expanded: false }, theme).render(120)), /→ user|YOU/);
    }
  }));

  it("puts report fields into details and a header chip; reports without fields have no chip", withFakeTmux(async (dir) => {
    const { queueReport, formatReportChip } = await import("../pi-extension/subagents/reports.ts");
    const { api, sentMessages, registeredMessageRenderers } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const child = makeChild(dir);
    const fields = { status: "done" as const, contractChanges: "GET /x", branch: "feat/x", commit: "abc1234def" };
    assert.equal(formatReportChip(fields), "done · contract changes · branch feat/x@abc1234");
    assert.equal(formatReportChip({ status: "partial", commit: "abc1234", openQuestions: "?" }), "partial · commit abc1234 · open questions");
    queueReport(child.sessionFile, { v: 2, re: "wo-1", state: "report", report: "Status: done\nContract changes: GET /x", aborted: false, fields });
    queueReport(child.sessionFile, { v: 2, re: "wo-2", state: "report", status: "cancelled", report: "Stopped", aborted: true, fields: { status: "cancelled" } });
    queueReport(child.sessionFile, { v: 2, state: "report", report: "plain prose", aborted: false });
    testApi.deliverPendingReport(child);
    const [withFields, cancelled, plainReport] = sentMessages.map(({ message }) => message);
    assert.equal(withFields.content, `Sub-agent "api" reports on wo-1 [done · contract changes · branch feat/x@abc1234]:\n\nStatus: done\nContract changes: GET /x`);
    assert.deepEqual(withFields.details.fields, fields);
    assert.match(cancelled.content, /^Sub-agent "api" reports on wo-2 \(aborted\) \[cancelled\]:/);
    assert.equal(plainReport.content, `Sub-agent "api" reports:\n\nplain prose`);
    assert.equal(plainReport.details.fields, undefined);

    const { renderer } = registeredMessageRenderers.find((entry: any) => entry.name === "subagent_report");
    const collapsed = plain(renderer(withFields, { expanded: false }, theme).render(120));
    assert.match(collapsed, /✓ api \(repo\) — reports wo-1 · done · contract changes · branch feat\/x@abc1234/);
    assert.match(collapsed, /Contract changes: GET \/x/);
    assert.doesNotMatch(collapsed, /Sub-agent "api" reports/, "the content header is not repeated in the body");
    const long = { ...plainReport, content: `Sub-agent "api" reports:\n\n${Array.from({ length: 9 }, (_, i) => `line ${i}`).join("\n")}` };
    const plainBox = plain(renderer(long, { expanded: false }, theme).render(120));
    // The status chip takes the palette colour of its report status.
    const { PALETTE } = paletteModule;
    const chipPhases = { done: "done", blocked: "failed", partial: "interrupted", cancelled: "ready", failed: "failed", unknown: "review" } as const;
    for (const [status, phase] of Object.entries(chipPhases)) {
      const msg = { ...withFields, details: { ...withFields.details, fields: { status } } };
      const header = renderer(msg, { expanded: false }, theme).render(120).find((line: string) => line.includes("reports"));
      assert.ok(header.includes(`${PALETTE[phase].ansi}${status}`), `${status} chip is ${phase}`);
    }
    assert.match(plainBox, /◆ api \(repo\) — reports/);
    assert.match(plainBox, /… 4 more lines/);
    assert.match(renderer(long, { expanded: true }, theme).render(120).join("\n"), /line 8/);
  }));
});

describe("/flock command (flock-command.ts)", async () => {
  const { childMenuItems, goalMenuItems, flockCompletions, runFlock } = await import("../pi-extension/subagents/flock-command.ts");
  const children = [
    { name: "api", label: "◆5 api · active · wo-7" },
    { name: "web", label: "◆6 web · waiting" },
  ];
  const profiles = [{ name: "repo", description: "Per-repo agent" }, { name: "scout", description: "Read-only recon" }];
  /** Dashboard data for the two children: api works on wo-7 (wo-8 queued), web asks q-2 for the user. */
  const dashboardData = (over: any = {}) => ({
    title: "🦆 FLOCK · 1 active · 1 asking", flockOn: true, autoApprove: false,
    children: [
      { name: "api", glyph: "⠋", identity: "◆5 api", status: "active · bash 12s", cwd: "/r/api", branch: "pi-intent/api-1", order: "wo-7", queued: ["wo-8"], snippet: "running npm test", questions: [], reminded: false },
      { name: "web", glyph: "?", identity: "◆6 web", status: "asking 2m · q-2 → YOU", cwd: "/r/web", queued: [], questions: [{ id: "q-2", re: "wo-3", audience: "user", question: "v1 or v2?" }], reminded: true, report: { re: "wo-2", chip: "◐ partial", text: "Status: partial\nChanges: x" } },
    ],
    ...over,
  });
  const ESC = "\x1b";
  const DOWN = "\x1b[B";

  /**
   * Fake host + ui: `answers` feeds select/input/editor/confirm in order; `keys` holds the keys typed
   * into each dashboard opening (Esc is pressed after them); every call is recorded.
   */
  function harness(state: any = {}, answers: unknown[] = [], keys: string[][] = [], data: any = dashboardData()) {
    const calls: string[] = [];
    const s = { children: [], flockOn: true, autoApprove: false, ...state };
    const next = (kind: string, title: string, options?: string[]) => {
      calls.push(`${kind}:${title}${options ? ` [${options.join(" | ")}]` : ""}`);
      return answers.shift();
    };
    const screens: string[][] = [];
    const ctx = { ui: {
      select: async (title: string, options: string[]) => next("select", title, options),
      input: async (title: string) => next("input", title),
      editor: async (title: string) => next("editor", title),
      confirm: async (title: string) => next("confirm", title),
      notify: (text: string) => { calls.push(`notify:${text}`); },
      custom: (factory: Function, options: any) => new Promise((done) => {
        calls.push(`dashboard${options?.overlay ? "" : " (not an overlay)"}`);
        const view = factory({ terminal: { rows: 40 }, requestRender() {} }, {}, {}, done);
        for (const key of keys.shift() ?? []) view.handleInput(key);
        screens.push(view.render(120));
        view.handleInput(ESC);
      }),
    } } as any;
    const host = {
      state: () => s,
      dashboard: () => data,
      profiles: () => profiles,
      progress: async () => { calls.push("progress"); },
      legend: async () => { calls.push("legend"); },
      focus: (_: any, name: string) => calls.push(`focus ${name}`),
      peek: async (_: any, name: string) => { calls.push(`peek ${name}`); },
      close: (_: any, name: string) => calls.push(`close ${name}`),
      goal: async (_: any, command: string, text = "") => { calls.push(`goal ${command}${text ? ` ${text}` : ""}`); },
      spawn: (_: any, profile: string, task: string) => calls.push(`spawn ${profile}: ${task}`),
      setFlock: (_: any, on: boolean) => calls.push(`flock ${on}`),
      setAuto: (_: any, on: boolean) => calls.push(`auto ${on}`),
      message: (_: any, name: string, kind: string, text: string, re?: string) => calls.push(`message ${kind} ${name}${re ? ` re ${re}` : ""}: ${text}`),
      toggleTools: () => calls.push("tools"),
      backToLead: () => calls.push("lead"),
    };
    return { calls, screens, run: (args: string) => runFlock(args, ctx, host as any) };
  }

  it("offers only child items inside a child pane", () => {
    const labels = (inChild: any) => childMenuItems(inChild).map((item: any) => item.label);
    assert.deepEqual(labels({ persistent: true, toolsShown: true }), ["Back to lead", "Progress", "Tools list: shown → hide"]);
    assert.deepEqual(labels({ persistent: false, toolsShown: false }), ["Back to lead", "Tools list: hidden → show"]);
  });

  it("builds the goal submenu from the goal state", () => {
    const goalLabels = (goal: any) => goalMenuItems(goal).map((item: any) => item.label);
    assert.deepEqual(goalLabels(undefined), ["Set goal…"]);
    assert.deepEqual(goalLabels({ status: "active", criteria: ["a"] }), ["Add acceptance check… (1/12)", "Lead may also…", "Show", "Pause", "Complete…", "Clear…"]);
    assert.deepEqual(goalLabels({ status: "paused", criteria: [] }), ["Resume…", "Lead may also…", "Show", "Clear…"]);
    assert.deepEqual(goalLabels({ status: "complete", criteria: [] }), ["Set new goal…", "Show", "Clear…"]);
  });

  it("runs each direct action without a menu", async () => {
    const h = harness({ children });
    for (const args of ["progress", "focus api", "peek web", "goal set ship it", "goal check tests pass", "goal show", "goal pause", "goal resume", "goal complete", "goal clear", "spawn scout map auth", "on", "off", "auto on", "auto off"]) await h.run(args);
    assert.deepEqual(h.calls, ["progress", "focus api", "peek web", "goal set ship it", "goal check tests pass", "goal show", "goal pause", "goal resume", "goal complete", "goal clear", "spawn scout: map auth", "flock true", "flock false", "auto true", "auto false"]);
  });

  it("falls back to the matching menu step when an argument is missing or unknown", async () => {
    let h = harness({ children }, ["◆6 web · waiting"]);
    await h.run("focus");
    assert.deepEqual(h.calls, ["select:Focus child [◆5 api · active · wo-7 | ◆6 web · waiting]", "focus web"]);

    h = harness({ children }, ["◆5 api · active · wo-7"]);
    await h.run("peek nobody");
    assert.deepEqual(h.calls.at(-1), "peek api");

    h = harness({}, ["Set goal…", "the objective"]);
    await h.run("goal");
    assert.deepEqual(h.calls, ["select:Goal [Set goal…]", "editor:Goal objective (max 2000 chars)", "goal set the objective"]);

    h = harness({ goal: { status: "active", criteria: [] } }, ["a check"]);
    await h.run("goal check");
    assert.deepEqual(h.calls, ["input:Acceptance check (max 500 chars)", "goal check a check"]);

    h = harness({ goal: { status: "active", criteria: [], leadMay: ["push"] } }, ["Lead may also…", "push, tag"]);
    await h.run("goal");
    assert.deepEqual(h.calls.slice(1), ["input:Lead may also (comma list, or none)", "goal lead-may push, tag"]);

    h = harness({}, ["scout — Read-only recon", ""]);
    await h.run("spawn nope");
    assert.deepEqual(h.calls, ["select:Spawn agent [repo — Per-repo agent | scout — Read-only recon]", "editor:Task for scout (empty: wait for instructions)", "spawn scout: "]);

    h = harness({}, ["do it"]);
    await h.run("spawn repo");
    assert.deepEqual(h.calls, ["editor:Task for repo (empty: wait for instructions)", "spawn repo: do it"]);

    h = harness({}, []);
    await h.run("focus");
    assert.deepEqual(h.calls, ["notify:No open children."]);

    // No select menu any more: no args, unknown args and `auto` without on/off open the dashboard overlay.
    for (const args of ["", "bogus words", "orchestrate on", "auto"]) {
      h = harness();
      await h.run(args);
      assert.deepEqual(h.calls, ["dashboard"]);
    }
  });

  it("keeps the child menu inside child panes", async () => {
    let h = harness({ inChild: { persistent: true, toolsShown: false } }, ["Tools list: hidden → show"]);
    await h.run("");
    assert.deepEqual(h.calls, ["select:🦆 Flock [Back to lead | Progress | Tools list: hidden → show]", "tools"]);
    h = harness({ inChild: { persistent: true, toolsShown: false } });
    await h.run("progress");
    assert.deepEqual(h.calls, ["progress"]);
    h = harness({ inChild: { persistent: false, toolsShown: false } }, [undefined]);
    await h.run("progress");
    assert.deepEqual(h.calls, ["select:🦆 Flock [Back to lead | Tools list: hidden → show]"]);
    // Back to lead: from the menu (first item, so Enter takes it) or directly.
    h = harness({ inChild: { persistent: true, toolsShown: false } }, ["Back to lead"]);
    await h.run("");
    await h.run("lead");
    assert.deepEqual(h.calls, ["select:🦆 Flock [Back to lead | Progress | Tools list: hidden → show]", "lead", "lead"]);
  });

  it("returns to the dashboard after each sub-dialog; Esc closes it", async () => {
    // g → Goal → Esc → dashboard → s → profile → Esc in editor → profile list → Esc → dashboard → Esc.
    const h = harness({}, [undefined, "repo — Per-repo agent", undefined, undefined], [["g"], ["s"], []]);
    await h.run("");
    assert.deepEqual(h.calls.map((call) => call.replace(/ \[.*\]$/, "")), [
      "dashboard", "select:Goal", "dashboard", "select:Spawn agent", "editor:Task for repo (empty: wait for instructions)", "select:Spawn agent", "dashboard",
    ]);
  });

  it("asks before closing a child and closes only on yes", async () => {
    let h = harness({ children }, [false]);
    await h.run("close api");
    assert.deepEqual(h.calls, ["confirm:Close api?"]);
    h = harness({ children }, [true]);
    await h.run("close api");
    assert.deepEqual(h.calls, ["confirm:Close api?", "close api"]);
    h = harness({ children }, [true], [[DOWN, "c"]]);
    await h.run("");
    assert.deepEqual(h.calls, ["dashboard", "confirm:Close web?", "close web", "dashboard"]);
  });

  it("runs every dashboard key on the selected child and reopens on it", async () => {
    const run = async (keys: string[], answers: unknown[] = [], state: any = {}, data?: any) => {
      const h = harness(state, answers, [keys, []], data);
      await h.run("");
      return h.calls;
    };
    // Enter focuses the pane and leaves the dashboard closed.
    assert.deepEqual(await run(["\r"]), ["dashboard", "focus api"]);
    assert.deepEqual(await run([DOWN, "p"]), ["dashboard", "peek web", "dashboard"]);
    assert.deepEqual(await run(["m"], ["New order — new work for api, one report", "  run the e2e suite\n"]), [
      "dashboard", "select:Message api [New order — new work for api, one report | Info — context only, no turn, no report]", "editor:Order for api", "message order api: run the e2e suite", "dashboard",
    ]);
    assert.deepEqual((await run(["m"], ["Info — context only, no turn, no report", "fyi"])).at(-2), "message info api: fyi");
    assert.deepEqual(await run(["m"], [undefined]), ["dashboard", "select:Message api [New order — new work for api, one report | Info — context only, no turn, no report]", "dashboard"], "Esc in the kind picker sends nothing");
    assert.deepEqual(await run(["m"], ["New order — new work for api, one report", "  "]), ["dashboard", "select:Message api [New order — new work for api, one report | Info — context only, no turn, no report]", "editor:Order for api", "dashboard"], "an empty editor sends nothing");
    // One open question: no picker, `re` is set.
    assert.deepEqual(await run([DOWN, "a"], ["v2"]), ["dashboard", 'editor:Answer q-2 from web: "v1 or v2?"', "message answer web re q-2: v2", "dashboard"]);
    // Several: pick the q-N; the oldest is first.
    const two = dashboardData();
    two.children[1].questions.push({ id: "q-3", audience: "orchestrator", question: "port?" });
    assert.deepEqual(await run([DOWN, "a"], ["re q-3 · port?", "8080"], {}, two), [
      "dashboard", "select:Answer web [re q-2 → YOU · v1 or v2? | re q-3 · port?]", 'editor:Answer q-3 from web: "port?"', "message answer web re q-3: 8080", "dashboard",
    ]);
    assert.deepEqual(await run(["x"], [true]), ["dashboard", "confirm:Cancel wo-7 for api?", "message cancel api re wo-7: ", "dashboard"]);
    assert.deepEqual(await run(["x"], [false]), ["dashboard", "confirm:Cancel wo-7 for api?", "dashboard"]);
    assert.deepEqual(await run(["l"]), ["dashboard", "legend", "dashboard"]);
    assert.deepEqual(await run(["o"]), ["dashboard", "flock false", "dashboard"]);
    assert.deepEqual(await run(["u"]), ["dashboard", "auto true", "dashboard"]);
    assert.deepEqual(await run(["g"], ["Set goal…", "ship it"]), ["dashboard", "select:Goal [Set goal…]", "editor:Goal objective (max 2000 chars)", "goal set ship it", "dashboard"]);
    assert.deepEqual(await run(["s"], ["scout — Read-only recon", "map auth"]), ["dashboard", "select:Spawn agent [repo — Per-repo agent | scout — Read-only recon]", "editor:Task for scout (empty: wait for instructions)", "spawn scout: map auth", "dashboard"]);
  });

  it("ignores keys that don't apply to the selection, and unknown keys", async () => {
    const ignored = async (keys: string[], data = dashboardData()) => {
      const h = harness({}, [], [keys], data);
      await h.run("");
      assert.deepEqual(h.calls, ["dashboard"], keys.join(" "));
    };
    await ignored(["a"]); // api has no question
    await ignored([DOWN, "x"]); // web has no open order
    await ignored(["z", "1", " ", "\t"]);
    await ignored(["s", "u"], dashboardData({ flockOn: false })); // spawn and auto need flock mode
    await ignored(["\r", "p", "m", "a", "x", "c"], dashboardData({ children: [] })); // child keys need a child
    await ignored([DOWN, DOWN, DOWN, "?", "?"]); // moving past the end and toggling help run nothing
  });

  it("renders the goal, the list, the selected child's details and a key bar lit for the selection", async () => {
    const { FlockDashboard } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const plainText = (lines: string[]) => lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
    let data: any = dashboardData({ goal: { objective: "Ship odds-api v2", criteria: ["tests pass", "docs"], status: "active" }, recap: "2m ago · merged api" });
    let renders = 0;
    const picks: any[] = [];
    const view = new FlockDashboard({ terminal: { rows: 40 }, requestRender: () => { renders++; } }, () => data, (pick: any) => picks.push(pick), "web");
    const raw = view.render(110);
    const lines = plainText(raw);
    assert.equal(lines.length, 32, "80% of 40 rows");
    assert.ok(raw.every((line: string) => visibleWidth(line) === 110), "every line spans the overlay");
    const text = lines.join("\n");
    assert.match(lines[0], /^╭ 🦆 FLOCK · 1 active · 1 asking ─+ mode ● auto ○ ╮$/);
    assert.match(text, /◎ Ship odds-api v2 · active · checks 2/);
    assert.match(text, /• tests pass/);
    assert.match(text, /↳ 2m ago · merged api/);
    assert.match(text, /│ {3}⠋ ◆5 api +│/);
    assert.match(text, /│ › \? ◆6 web +│/);
    assert.match(text, /│ \? ◆6 web  asking 2m · q-2 → YOU  ⏰ reminder sent +│/);
    assert.match(text, /cwd +\/r\/web/);
    // The open question leads the details in an amber box that says which key answers it.
    const amber = paletteModule.PALETTE.question.ansi;
    const banner = lines.findIndex((line) => line.includes("QUESTION FOR YOU · q-2"));
    assert.match(lines[banner], /│ ╭─ QUESTION FOR YOU · q-2 ─+╮ │$/);
    assert.match(lines[banner + 1], /│ │ v1 or v2\? +│ │$/);
    assert.match(lines[banner + 2], /│ │ Press a to answer +│ │$/);
    assert.match(lines[banner + 3], /│ ╰─+╯ │$/);
    assert.ok(raw[banner].includes(`${amber}╭─`), "amber box");
    assert.match(text, /Report on wo-2  ◐ partial/);
    assert.match(text, / Changes: x/);
    data.children[1].report.text = "Status: done\n\x1b[2Jcleared\x07";
    assert.ok(!view.render(110).join("").includes("\x1b[2J"), "control sequences in child text never reach the overlay");
    // web asks but has no order: `a` is the next step (inverse amber), `x` dim, the rest lit.
    const bar = raw.find((line: string) => line.includes("peek"))!;
    assert.ok(bar.includes(`${amber}\x1b[1;7m a answer \x1b[0m`), "a is highlighted");
    assert.match(bar, /\x1b\[1mp\x1b\[0m peek/);
    assert.ok(bar.includes(`${paletteModule.PALETTE.ready.ansi}x cancel`), "x is unlit");

    // ↑ selects api: its order, queue, branch and snippet; then `?` shows key help without picking.
    view.handleInput("\x1b[A");
    const api = plainText(view.render(110)).join("\n");
    assert.match(api, /order +wo-7 · queued wo-8/);
    assert.match(api, /branch +pi-intent\/api-1/);
    assert.match(api, /latest +↳ running npm test/);
    view.handleInput("?");
    assert.match(plainText(view.render(110)).join("\n"), /Keys · unlit keys don't apply/);
    assert.equal(renders, 2, "selection and help re-render; nothing else");
    assert.deepEqual(picks, []);
    view.handleInput("p");
    assert.deepEqual(picks, [{ action: "peek", name: "api" }]);

    // No children: the right side shows the goal and the spawn hint; narrow widths stay in bounds.
    view.handleInput("?");
    data = dashboardData({ children: [], goal: { objective: "Ship it", criteria: [], status: "active" } });
    const empty = plainText(view.render(60)).join("\n");
    assert.match(empty, /no children/);
    assert.match(empty, /◎ Ship it/);
    assert.match(empty, /Spawn agent \(s\)/);
    assert.ok(view.render(30).every((line: string) => visibleWidth(line) === 30));
  });

  it("opens on the child that most needs the user and highlights its next-step key (U-4)", async () => {
    const { FlockDashboard, urgency } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const { PALETTE } = paletteModule;
    const kid = (name: string, attention?: string, questions: any[] = []) => ({ name, glyph: "·", identity: name, status: "", queued: [], questions, reminded: false, ...(attention ? { attention } : {}) });
    const userQ = kid("smoke", "question", [{ id: "q-1", audience: "user", question: "dev or nonprod?" }]);
    const leadQ = kid("lead-q", "question", [{ id: "q-5", audience: "orchestrator", question: "Which port?" }]);
    const review = kid("web", "review");
    const done = kid("docs", "done");
    const failed = kid("ci", "failed");
    assert.deepEqual([userQ, review, failed, done, leadQ, kid("api")].map(urgency), [4, 3, 2, 1, 0, 0]);
    const open = (children: any[], selected?: string) => {
      const view = new FlockDashboard({ terminal: { rows: 40 }, requestRender() {} }, () => dashboardData({ children }), () => {}, selected);
      const raw = view.render(120);
      const selectedRow = raw.map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")).find((line: string) => line.includes("›"))!;
      return { raw, selected: selectedRow.match(/› · (\S+)/)![1], bar: raw.find((line: string) => line.includes("peek"))! };
    };
    assert.equal(open([kid("api"), done, leadQ, review, userQ]).selected, "smoke");
    assert.equal(open([kid("api"), done, leadQ, review]).selected, "web");
    assert.equal(open([kid("api"), done, failed, review]).selected, "web");
    assert.equal(open([kid("api"), leadQ, done, failed]).selected, "ci", "UX-3: a failure before a close");
    assert.equal(open([kid("api"), leadQ, done]).selected, "docs");
    assert.equal(open([kid("api"), leadQ]).selected, "api", "nothing urgent: the first child");
    assert.equal(open([kid("api"), userQ], "api").selected, "api", "reopening keeps the chosen child");

    // The recommended key is inverse in its state colour; other keys stay plainly lit.
    const inverse = (phase: keyof typeof PALETTE, label: string) => `${PALETTE[phase].ansi}\x1b[1;7m ${label} \x1b[0m`;
    assert.ok(open([userQ]).bar.includes(inverse("question", "a answer")));
    assert.ok(open([leadQ]).bar.includes(inverse("question", "a answer")));
    assert.ok(open([review]).bar.includes(inverse("review", "Enter focus")));
    assert.ok(open([done]).bar.includes(inverse("done", "c close")));
    assert.ok(open([failed]).bar.includes(inverse("failed", "p peek")), "UX-3: peek at what broke");
    assert.ok(!open([kid("api")]).bar.includes("\x1b[1;7m"), "no next step, no highlight");

    // A lead question gets the same banner, addressed to the lead.
    const lead = open([leadQ]).raw.map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")).join("\n");
    assert.match(lead, /╭─ QUESTION FOR THE LEAD · q-5 ─+╮/);
    assert.match(lead, /│ Which port\? +│/);
    // Several questions: the user's leads the banner, all are listed.
    const both = open([kid("x", "question", [leadQ.questions[0], userQ.questions[0]])]).raw.map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")).join("\n");
    assert.match(both, /QUESTION FOR YOU · q-1/);
    assert.match(both, /Questions[\s\S]*q-5[\s\S]*q-1 → YOU/);
  });

  it("a question in the child's pane highlights Enter; a stays for questions to the lead (U-8)", async () => {
    const { FlockDashboard } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const { PALETTE } = paletteModule;
    const kid = (questions: any[]) => ({ name: "web", glyph: "?", identity: "web", status: "", queued: [], questions, reminded: false, attention: "question" });
    const inPane = { id: "q-1", audience: "user", question: "Ship?", inPane: true };
    const toLead = { id: "q-2", audience: "orchestrator", question: "Port?" };
    const render = (questions: any[]) => new FlockDashboard({ terminal: { rows: 40 }, requestRender() {} }, () => dashboardData({ children: [kid(questions)] }), () => {}).render(120);
    const bar = (questions: any[]) => render(questions).find((line: string) => line.includes("peek"))!;
    const inverse = (label: string) => `${PALETTE.question.ansi}\x1b[1;7m ${label} \x1b[0m`;
    assert.ok(bar([inPane]).includes(inverse("Enter focus")), "Enter is the next step");
    assert.ok(bar([inPane]).includes(`${PALETTE.ready.ansi}a answer`), "a is unlit");
    assert.match(render([inPane]).map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")).join("\n"), /QUESTION FOR YOU · q-1[\s\S]*Press Enter to answer in its pane/);
    assert.ok(bar([inPane, toLead]).includes(inverse("Enter focus")), "the user's question leads");
    assert.ok(bar([toLead]).includes(inverse("a answer")));
    // `a` and `m` only offer the lead's question; with only a pane question, `a` does nothing.
    const data = dashboardData({ children: [{ ...dashboardData().children[1], questions: [inPane, toLead] }] });
    let h = harness({}, ["Port 80"], [["a"], []], data);
    await h.run("");
    assert.deepEqual(h.calls, ["dashboard", 'editor:Answer q-2 from web: "Port?"', "message answer web re q-2: Port 80", "dashboard"]);
    h = harness({}, [undefined], [["m"], []], data);
    await h.run("");
    assert.doesNotMatch(h.calls[1], /q-1/);
    h = harness({}, [], [["a"]], dashboardData({ children: [{ ...dashboardData().children[1], questions: [inPane] }] }));
    await h.run("");
    assert.deepEqual(h.calls, ["dashboard"]);
  });

  it("m offers to answer an open question first and runs the answer flow; the editor names the question (U-4)", async () => {
    const answerLabel = 'Answer q-2: "v1 or v2?" — reply to its question; it continues the current order';
    const menu = `select:Message web [${answerLabel} | New order — new work for web, one report | Info — context only, no turn, no report]`;
    let h = harness({}, [answerLabel, "v2"], [[DOWN, "m"], []]);
    await h.run("");
    assert.deepEqual(h.calls, ["dashboard", menu, 'editor:Answer q-2 from web: "v1 or v2?"', "message answer web re q-2: v2", "dashboard"]);
    // Still possible to send a new order on purpose.
    h = harness({}, ["New order — new work for web, one report", "next task"], [[DOWN, "m"], []]);
    await h.run("");
    assert.deepEqual(h.calls, ["dashboard", menu, "editor:Order for web", "message order web: next task", "dashboard"]);
    // A long question is shortened in the menu and the editor title.
    const data = dashboardData();
    data.children[1].questions[0].question = "word ".repeat(60);
    h = harness({}, [], [[DOWN, "m"], []], data);
    await h.run("");
    assert.match(h.calls[1], /Answer q-2: "(word ){11}word…" — /);
    h = harness({}, ["x"], [[DOWN, "a"], []], data);
    await h.run("");
    assert.match(h.calls[1], /^editor:Answer q-2 from web: "(word ){23}word…"$/);
  });

  it("? explains what to do in each state, not just the keys (U-4)", async () => {
    const { FlockDashboard } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const view = new FlockDashboard({ terminal: { rows: 40 }, requestRender() {} }, () => dashboardData(), () => {});
    view.handleInput("?");
    const text = view.render(120).map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")).join("\n");
    assert.match(text, /What to do when a child…/);
    assert.match(text, /\? asks YOU +Enter → answer the dialog in its pane/);
    assert.match(text, /\? asks the lead +nothing: the lead answers; a answers it yourself/);
    assert.match(text, /● reported +Enter → read the report in its pane/);
    assert.match(text, /✓ ready to close +c → close it/);
    assert.match(text, /Keys · unlit keys/);
  });

  it("opens the Legend from the dashboard and directly; it lists every palette state, the badge and ⏰", async () => {
    let h = harness({}, [], [["l"]]);
    await h.run("");
    assert.deepEqual(h.calls, ["dashboard", "legend", "dashboard"]);
    h = harness();
    await h.run("legend");
    assert.deepEqual(h.calls, ["legend"]);

    const { PALETTE } = paletteModule;
    const lines: string[] = (subagentsModule as any).__test__.legendLines();
    for (const [phase, swatch] of Object.entries(PALETTE)) {
      assert.ok(lines.some((line) => line.startsWith(swatch.ansi) && line.includes(phase) && line.includes(swatch.meaning)), phase);
    }
    const plain = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
    assert.ok(plain.some((line) => /◆1 .*identity/.test(line)));
    assert.ok(plain.some((line) => line.startsWith("⏰")));

    // Same scrollable view as Progress: title, lines, Esc closes.
    const { api, registeredCommands } = createMockExtensionApi();
    api.getActiveTools = () => [];
    (subagentsModule as any).default(api);
    const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
    let rendered: string[] = [];
    const ctx = { hasUI: true, sessionManager: { getBranch: () => [] }, ui: {
      select: async () => "Legend",
      custom: (factory: Function) => new Promise<void>((done) => {
        const view = factory({ terminal: { rows: 40 }, requestRender() {} }, theme, {}, done);
        rendered = view.render(100);
        view.handleInput("\x1b");
      }),
    } };
    await registeredCommands.find((c: any) => c.name === "flock").handler("legend", ctx);
    assert.match(rendered[0], /^Legend/);
    assert.match(rendered.at(-1)!, /Esc close/);
  });

  it("completes actions, then child names, goal subcommands, profiles and on/off", () => {
    const state = { children, flockOn: true, autoApprove: false };
    const complete = (prefix: string, s: any = state) => flockCompletions(prefix, s, () => profiles)?.map((item: any) => `${item.value}|${item.description}`) ?? null;
    assert.deepEqual(complete("")!.map((item) => item.split("|")[0]), ["progress", "legend", "focus ", "peek ", "close ", "goal ", "spawn ", "on", "off", "auto "]);
    assert.deepEqual(complete("p"), ["progress|Goal, children and recap", "peek |Show a child pane without moving"]);
    assert.deepEqual(complete("focus "), ["focus api|◆5 api · active · wo-7", "focus web|◆6 web · waiting"]);
    assert.deepEqual(complete("close w"), ["close web|◆6 web · waiting"]);
    assert.deepEqual(complete("peek a"), ["peek api|◆5 api · active · wo-7"]);
    assert.deepEqual(complete("goal ")!.map((item) => item.split("|")[0]), ["goal set", "goal check", "goal lead-may", "goal notes", "goal show", "goal pause", "goal resume", "goal complete", "goal clear"]);
    assert.deepEqual(complete("goal c"), ["goal check|Add an acceptance check", "goal complete|Mark done (asks first)", "goal clear|Remove the goal (asks first)"]);
    assert.deepEqual(complete("spawn s"), ["spawn scout|Read-only recon"]);
    assert.deepEqual(complete("auto "), ["auto on|Launch without asking", "auto off|Ask before each launch"]);
    assert.equal(complete("goal set ship"), null);
    assert.equal(complete("zzz"), null);
    assert.equal(complete("on "), null);
    assert.deepEqual(complete("", { ...state, inChild: { persistent: true, toolsShown: false } }), ["lead|Back to the lead's pane", "progress|Goal, children and recap"]);
    assert.deepEqual(complete("", { ...state, inChild: { persistent: false, toolsShown: false } }), ["lead|Back to the lead's pane"]);
  });
});

describe("flock panel and dashboard in the lead (U-3)", () => {
  const testApi = (subagentsModule as any).__test__;
  const runningMap = testApi.runningSubagents as Map<string, any>;
  const strip = (lines: string[]) => lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
  const on = { flockOn: true, autoApprove: false };
  const goal = { objective: "Ship odds-api v2 contract", criteria: ["provider tests", "consumer tests"], status: "active" };
  const makeChild = (dir: string, name: string, surface: string, extra: any = {}) => ({
    id: name, name, agent: "repo", task: "", surface, startTime: 1_000_000 - 30_000, interactive: true, persistent: true,
    sessionFile: join(dir, `${name}.jsonl`), registryDir: join(dir, "artifacts"),
    statusState: createStatusState({ startTimeMs: 1_000_000 - 1000 }),
    ...extra,
  });

  /** Fake tmux, no TMUX_PANE and a fixed clock, so nothing touches real panes. */
  function withLead(run: (dir: string) => Promise<void> | void) {
    return async () => {
      const dir = mkdtempSync(join(tmpdir(), "pi-u3-"));
      writeFileSync(join(dir, "tmux"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const prev = { path: process.env.PATH, pane: process.env.TMUX_PANE, now: Date.now, motion: process.env.PI_FLOCK_REDUCED_MOTION };
      process.env.PATH = `${dir}:${prev.path}`;
      delete process.env.TMUX_PANE;
      delete process.env.PI_FLOCK_REDUCED_MOTION;
      Date.now = () => 1_000_000;
      try {
        await run(dir);
      } finally {
        runningMap.clear();
        Date.now = prev.now;
        process.env.PATH = prev.path;
        restoreEnvVar("TMUX_PANE", prev.pane);
        restoreEnvVar("PI_FLOCK_REDUCED_MOTION", prev.motion);
        rmSync(dir, { recursive: true, force: true });
      }
    };
  }

  it("is one line with no children and no goal, one dim line with flock mode off", () => {
    assert.deepEqual(strip(testApi.renderFlockPanelLines([], 100, new Map(), on)), ["🦆 FLOCK · no children · mode ● auto ○ · /flock"]);
    assert.deepEqual(strip(testApi.renderFlockPanelLines([], 100, new Map(), { flockOn: true, autoApprove: true })), ["🦆 FLOCK · no children · mode ● auto ● · /flock"]);
    const off = testApi.renderFlockPanelLines([makeChild("/tmp", "api", "%1")], 100, new Map(), { flockOn: false, autoApprove: false });
    assert.deepEqual(strip(off), ["🦆 flock off · /flock"]);
    assert.ok(off[0].startsWith(paletteModule.PALETTE.ready.ansi), "dim");
    assert.equal(strip(testApi.renderFlockPanelLines([], 20, new Map(), on))[0], "🦆 FLOCK · no child…");
  });

  it("shows the goal badge and a goal line with the check count, with or without children", withLead(() => {
    const lines = strip(testApi.renderFlockPanelLines([], 80, new Map(), { ...on, goal }));
    assert.equal(lines.length, 3);
    assert.match(lines[0], /^╭ 🦆 FLOCK · ◉ IN PROGRESS · no children ─+ mode ● auto ○ ╮$/);
    assert.match(lines[1], /^│ ◎ Ship odds-api v2 contract · checks 2 +│$/);
    assert.match(lines[2], /^╰ \/flock to open the dashboard ─+╯$/);
    const paused = strip(testApi.renderFlockPanelLines([], 80, new Map(), { ...on, goal: { ...goal, status: "paused" } }));
    assert.match(paused[0], /Ⅱ PAUSED/);
    // A long objective keeps the count.
    const long = strip(testApi.renderFlockPanelLines([], 40, new Map(), { ...on, goal: { ...goal, objective: "x".repeat(100) } }));
    assert.match(long[1], /^│ ◎ x+… · checks 2 │$/);
  }));

  it("lists several children with their states, question ids, → YOU for the user, and waddles the duck while one works", withLead((dir) => {
    const working = makeChild(dir, "api", "%5", { orders: new Map([["wo-7", "accepted"]]), activity: { toolActive: false, lastText: "running npm test" } });
    const asking = makeChild(dir, "web", "%6", { questions: new Map([["q-2", { re: "wo-3", audience: "user", question: "v1?" }]]) });
    const done = makeChild(dir, "docs", "%7", { merged: true });
    const phases = new Map([["%5", "working"], ["%6", "question"], ["%7", "done"]]);
    const panel = (now: number, width = 120) => { Date.now = () => now; return testApi.renderFlockPanelLines([working, asking, done], width, phases, { ...on, goal }); };
    const lines = strip(panel(1_000_000));
    assert.equal(lines.length, 7);
    assert.match(lines[0], /^╭ 🦆.. FLOCK · ◉ IN PROGRESS · 1 working · 1 asking · 1 ready to close ─+ mode ● auto ○ ╮$/);
    assert.match(lines[1], /◎ Ship odds-api v2 contract · checks 2/);
    assert.match(lines[2], /◉|⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏/);
    assert.match(lines[2], /◆5 api wo-7 \(\/|◆5 api wo-7 /);
    assert.match(lines[2], /↳ running npm test +working │$/);
    assert.match(lines[3], /\? .*◆6 web .* asking · q-2 → YOU │$/);
    assert.match(lines[4], /^│   ↳ asks YOU: "v1\?" · \/flock → a to answer +│$/);
    assert.match(lines[5], /✓ .*◆7 docs .* ready to close · merged · \/flock → c to close │$/);
    assert.match(lines[6], /^╰ \? web needs your answer · \/flock then a ─+╯$/);
    // The duck waddles one frame per 400ms while a child works and stays still under reduced motion.
    const duck = (now: number) => strip(panel(now))[0].slice(0, 7);
    assert.notEqual(duck(1_000_000), duck(1_000_400));
    process.env.PI_FLOCK_REDUCED_MOTION = "1";
    assert.match(strip(panel(1_000_400))[0], /^╭ 🦆 FLOCK ·/);
    assert.equal(duck(1_000_000), duck(1_000_400));
    // No one working: the duck sits still.
    delete process.env.PI_FLOCK_REDUCED_MOTION;
    assert.match(strip(testApi.renderFlockPanelLines([done], 100, phases, on))[0], /^╭ 🦆 FLOCK · 1 ready to close/);
  }));

  it("tells the user the next step under each attention row and in the hint, most urgent first (U-4)", withLead((dir) => {
    const { PALETTE } = paletteModule;
    const userQ = makeChild(dir, "smoke", "%1", { questions: new Map([["q-1", { re: "wo-1", audience: "user", question: "Use the dev stack or nonprod? ".repeat(6) }]]) });
    const leadQ = makeChild(dir, "lead-q", "%2", { questions: new Map([["q-5", { audience: "orchestrator", question: "Which port?" }]]) });
    const review = makeChild(dir, "web", "%3", { lastReport: { re: "wo-4", status: "partial", chip: "partial", text: "Status: partial" } });
    const done = makeChild(dir, "docs", "%4");
    const idle = makeChild(dir, "api", "%5");
    const phases = new Map([["%1", "question"], ["%2", "question"], ["%3", "review"], ["%4", "done"], ["%5", "ready"]]);
    const render = (agents: any[], width = 100) => testApi.renderFlockPanelLines(agents, width, phases, on);
    const text = (agents: any[], width = 100) => strip(render(agents, width));

    const all = text([idle, done, review, leadQ, userQ]);
    // A long question is cut; the instruction after it stays.
    const userGuide = all.find((line: string) => line.includes("asks YOU"))!;
    assert.match(userGuide, /^│   ↳ asks YOU: "Use the dev stack or nonprod\? .*…" · \/flock → a to answer │$/);
    assert.ok(all.some((line: string) => /^│   ↳ asks the lead: "Which port\?" +│$/.test(line)), "lead questions say who answers, no key");
    assert.ok(all.some((line: string) => /^│   ↳ reported on wo-4 · \/flock → Enter to review its pane +│$/.test(line)));
    assert.ok(all.some((line: string) => /docs .* ready to close · \/flock → c to close │$/.test(line)));
    assert.ok(render([userQ]).some((line: string) => line.includes(`${PALETTE.question.ansi}   ↳ asks YOU`)), "question guide is amber");
    assert.ok(render([review]).some((line: string) => line.includes(`${PALETTE.review.ansi}   ↳ reported`)), "review guide is in the review colour");

    // Hint priority: question for you > review > ready to close > generic. A lead question is not the user's step.
    const hint = (agents: any[]) => text(agents).at(-1);
    assert.match(hint([idle, done, review, leadQ, userQ])!, /^╰ \? smoke needs your answer · \/flock then a ─+╯$/);
    assert.match(hint([idle, done, leadQ, review])!, /^╰ ● web reported on wo-4 · \/flock then Enter ─+╯$/);
    assert.match(hint([idle, leadQ, done])!, /^╰ ✓ docs is ready to close · \/flock then c ─+╯$/);
    assert.match(hint([idle, leadQ])!, /^╰ \/flock to open the dashboard ─+╯$/);
    // Bold, in the state's colour.
    assert.ok(render([userQ]).at(-1)!.includes(`\x1b[1m${PALETTE.question.ansi}? smoke needs your answer`));
    assert.ok(render([done]).at(-1)!.includes(`\x1b[1m${PALETTE.done.ansi}✓ docs is ready to close`));
    // Narrow panels stay in bounds.
    for (const width of [60, 30, 12]) assert.ok(render([userQ, review, done], width).every((line: string) => visibleWidth(line) === width), `width ${width}`);

    // The dashboard view carries the same attention, so it can pick the same child.
    const view = testApi.dashboardView([idle, done, review, userQ], on, phases);
    assert.deepEqual(view.children.map((c: any) => [c.name, c.attention]), [["api", undefined], ["web", "review"], ["smoke", "question"], ["docs", "done"]]);
  }));

  it("stays within narrow widths, falling back to glyph counts", withLead((dir) => {
    const children = ["a", "b", "c"].map((name, i) => makeChild(dir, name, `%${i + 1}`, { activity: { toolActive: false, lastText: "some text" } }));
    for (const width of [50, 30, 16, 3]) {
      const lines = testApi.renderFlockPanelLines(children, width, new Map(), { ...on, goal });
      assert.ok(lines.every((line: string) => visibleWidth(line) === width), `width ${width}`);
    }
    assert.match(strip(testApi.renderFlockPanelLines(children, 30, new Map(), on))[0], /^╭ 3 starting ─+ mode ● auto ○ ╮$/);
    assert.match(strip(testApi.renderFlockPanelLines(children, 26, new Map(), on))[0], /^╭ 3◌ ─+ mode ● auto ○ ╮$/);
  }));

  it("sends dashboard messages through the subagent_message path and leaves the lead a quiet note", withLead((dir) => {
    const { api, sentMessages } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const child = makeChild(dir, "api", "%5", { questions: new Map([["q-1", { re: "wo-1" }], ["q-2", { re: "wo-1" }]]) });
    runningMap.set(child.id, child);
    const send = (kind: string, message: string, re?: string) => testApi.sendUserMessage({ name: "api", kind, message, re });
    send("order", "Run the e2e suite\nthen report");
    send("info", "heads-up");
    send("answer", "use v2", "q-1");
    send("cancel", "", "wo-1");
    const inbox = readFileSync(`${child.sessionFile}.inbox`, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(inbox, [
      { v: 2, id: "wo-1", kind: "order", text: "Run the e2e suite\nthen report" },
      { v: 2, id: "m-1", kind: "info", text: "heads-up" },
      { v: 2, id: "m-2", kind: "answer", re: "q-1", text: "use v2" },
      { v: 2, id: "m-3", kind: "cancel", re: "wo-1", text: "" },
    ]);
    assert.deepEqual(JSON.parse(readFileSync(`${child.sessionFile}.orders.json`, "utf8")), { "wo-1": "queued" });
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
    const failed = testApi.sendUserMessage({ name: "nobody", kind: "order", message: "x" });
    assert.ok(failed.details.error);
    assert.deepEqual(sentMessages, []);
  }));

  it("/flock opens the dashboard overlay on live data; m sends an order and the note renders dim", withLead(async (dir) => {
    const { queueQuestion, queueReport } = await import("../pi-extension/subagents/reports.ts");
    const { api, sentMessages, registeredCommands, registeredMessageRenderers } = createMockExtensionApi();
    api.getActiveTools = () => ["subagent"];
    (subagentsModule as any).default(api);
    const child = makeChild(dir, "api", "%5", { cwd: "/r/api" });
    runningMap.set(child.id, child);
    queueQuestion(child.sessionFile, { v: 2, id: "q-4", re: "wo-1", audience: "user", name: "api", agent: "repo", question: "Ship Friday?" });
    testApi.deliverPendingQuestion(child);
    queueReport(child.sessionFile, { v: 2, re: "wo-1", state: "report", report: "Status: partial\nChanges: a", aborted: false, fields: { status: "partial" } } as any);
    testApi.deliverPendingReport(child);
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
        if (opened.length === 1) screen = strip(view.render(120));
        view.handleInput(opened.length === 1 ? "m" : "\x1b");
      }),
    } };
    await registeredCommands.find((c: any) => c.name === "flock").handler("", ctx);
    assert.deepEqual(opened[0], { overlay: true, overlayOptions: { width: "90%", maxHeight: "80%", anchor: "center" } });
    assert.equal(opened.length, 2, "the dashboard reopens after the editor");
    const text = screen.join("\n");
    assert.match(text, /QUESTION FOR YOU · q-4/);
    // m with an open question offers the answer first; a new order is still one choice away.
    assert.deepEqual(selects[0], [
      'Answer q-4: "Ship Friday?" — reply to its question; it continues the current order',
      "New order — new work for api, one report",
      "Info — context only, no turn, no report",
    ]);
    assert.match(text, /Report on wo-1  ◐ partial/);
    assert.match(text, /cwd +\/r\/api/);
    assert.equal(sentMessages.length, 1);
    const note = sentMessages[0];
    assert.equal(note.message.content, 'You sent order wo-1 to "api": Bump the version');
    const { renderer } = registeredMessageRenderers.find((entry: any) => entry.name === "flock_user_message");
    const rendered = renderer(note.message, { expanded: false }, {}).render(80);
    assert.ok(rendered[1].startsWith(paletteModule.PALETTE.ready.ansi), "dim");
  }));
});

describe("home-relative display paths (U-6)", () => {
  const testApi = (subagentsModule as any).__test__;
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
    const lines = plain(testApi.renderFlockPanelLines([{ ...child, statusState: createStatusState({ startTimeMs: Date.now() }) }], 120));
    assert.match(lines[1], /\(fix\)/);
    assert.ok(!lines.join("\n").includes(home));

    const { FlockDashboard } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const data = { title: "t", flockOn: true, autoApprove: false, children: [{ name: "orders", glyph: "○", identity: "◆5 orders", status: "idle", cwd: repo, queued: [], questions: [], reminded: false }] };
    const text = plain(new FlockDashboard({ terminal: { rows: 40 }, requestRender() {} }, () => data as any, () => {}, "orders").render(110)).join("\n");
    assert.match(text, /cwd +~\/workspace\/pi-flock/);
    assert.ok(!text.includes(home));

    assert.equal(testApi.childPaneLabel(child), "orders · fix");
    assert.equal(testApi.childPaneLabel({ ...child, agent: "ops" }), "orders · fix");
    assert.equal(testApi.childPaneLabel({ ...child, agent: "scout", persistent: false }), "orders");
  });

  it("panel tag shows a persistent profile's intent, else its name unless it is repo", () => {
    const row = (extra: object) => plain(testApi.renderFlockPanelLines([{ ...child, ...extra, statusState: createStatusState({ startTimeMs: Date.now() }) }], 120))[1];
    assert.match(row({ agent: "ops", intent: undefined }), /orders \(ops\)/);
    assert.match(row({ agent: "ops" }), /\(fix\)/);
    assert.doesNotMatch(row({ agent: "repo", intent: undefined }), /\(repo\)/);
    assert.match(row({ agent: "scout", intent: undefined, persistent: false }), /\(scout\)/);
  });

  it("lead message content and tool result text keep the absolute path", async () => {
    const { queueReport } = await import("../pi-extension/subagents/reports.ts");
    const dir = mkdtempSync(join(tmpdir(), "pi-home-paths-"));
    const { api, sentMessages } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    try {
      const running = { ...child, sessionFile: join(dir, "orders.jsonl"), persistent: true, statusState: createStatusState({ startTimeMs: 0 }) };
      queueReport(running.sessionFile, { v: 2, re: "wo-1", state: "report", report: "Status: done", aborted: false } as any);
      testApi.deliverPendingReport(running);
      assert.equal(sentMessages.at(-1).message.content, `Sub-agent "orders" (fix) [${repo}] reports on wo-1:\n\nStatus: done`);
      const occupied = testApi.handleOccupiedSpawn({ name: "other", task: "x" }, { name: "orders" }, repo);
      assert.ok(occupied.content[0].text.startsWith(`Directory ${repo} already has`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("user questions in the child's own pane (U-8)", () => {
  const testApi = (subagentsModule as any).__test__;
  const runningMap = testApi.runningSubagents as Map<string, any>;
  const strip = (lines: string[]) => lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
  const UP = "\x1b[A";
  const DOWN = "\x1b[B";
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve)); };

  describe("question-dialog.ts", async () => {
    const { QuestionDialog, askInPane } = await import("../pi-extension/subagents/question-dialog.ts");
    const open = (q: any) => {
      const answers: Array<string | undefined> = [];
      const dialog = new QuestionDialog({ requestRender() {}, terminal: { rows: 40 } }, { id: "q-3", ...q }, (answer: string | undefined) => answers.push(answer));
      const type = (text: string) => { for (const ch of text) dialog.handleInput(ch); };
      return { dialog, answers, type, text: (width = 60) => strip(dialog.render(width)).join("\n") };
    };
    const options = [{ label: "v1", description: "keeps old clients" }, { label: "v2" }, { label: "both" }];

    it("renders in the flock frame, amber, every line exactly the width", () => {
      const { dialog, text } = open({ question: "Ship v1 or v2 of the odds endpoint?", options });
      const raw = dialog.render(60);
      assert.ok(raw.every((line: string) => visibleWidth(line) === 60));
      assert.ok(raw[0].startsWith(`${paletteModule.PALETTE.question.ansi}╭`), "amber frame");
      const lines = text().split("\n");
      assert.match(lines[0], /^╭ \? QUESTION FOR YOU · q-3 ─+╮$/);
      assert.match(lines[1], /^│ Ship v1 or v2 of the odds endpoint\? +│$/);
      assert.match(text(), /│ › 1\. v1 +│\n│      keeps old clients +│\n│   2\. v2 +│\n│   3\. both +│\n│   Other… +│/);
      assert.match(lines.at(-1)!, /^╰ ↑↓ move · Enter pick · Esc cancel ─+╯$/);
    });

    it("text: types an answer and Enter sends it; Esc cancels", () => {
      let d = open({ question: "Which branch?" });
      assert.match(d.text(), /Enter send · Esc cancel/);
      d.dialog.handleInput("\r");
      assert.deepEqual(d.answers, [], "an empty answer is not sent");
      d.type("main");
      assert.match(d.text(), /main/);
      d.dialog.handleInput("\r");
      assert.deepEqual(d.answers, ["main"]);
      d = open({ question: "Which branch?" });
      d.dialog.handleInput("\x1b");
      assert.deepEqual(d.answers, [undefined]);
    });

    it("single: Enter picks the option under the cursor; Esc cancels", () => {
      let d = open({ question: "Which?", options });
      d.dialog.handleInput(DOWN);
      d.dialog.handleInput(DOWN);
      d.dialog.handleInput(UP);
      assert.match(d.text(), /› 2\. v2/);
      d.dialog.handleInput("\r");
      assert.deepEqual(d.answers, ["v2"]);
      d = open({ question: "Which?", options });
      d.dialog.handleInput("\x1b");
      assert.deepEqual(d.answers, [undefined]);
    });

    it("Other…: types its own answer; Esc in the editor goes back to the list", () => {
      const d = open({ question: "Which?", options });
      for (let i = 0; i < 9; i++) d.dialog.handleInput(DOWN);
      assert.match(d.text(), /› Other…/, "the cursor stops on the last item");
      d.dialog.handleInput("\r");
      assert.match(d.text(), /Your answer:[\s\S]*Enter save · Esc back/);
      d.type("v3");
      d.dialog.handleInput("\x1b");
      assert.deepEqual(d.answers, []);
      assert.match(d.text(), /› Other…/);
      d.dialog.handleInput("\r");
      d.type("v3");
      d.dialog.handleInput("\r");
      assert.deepEqual(d.answers, ["v3"]);
    });

    it("multi: checkboxes toggle with Space or Enter; Submit joins picks and Other with `, `", () => {
      const d = open({ question: "Where?", options, multiSelect: true });
      assert.match(d.text(), /› \[ \] 1\. v1[\s\S]*\[ \] Other…[\s\S]*○ Submit[\s\S]*Space toggle/);
      d.dialog.handleInput(DOWN);
      d.dialog.handleInput(DOWN);
      d.dialog.handleInput(" ");
      d.dialog.handleInput(UP);
      d.dialog.handleInput(UP);
      d.dialog.handleInput("\r");
      assert.match(d.text(), /\[x\] 1\. v1[\s\S]*\[ \] 2\. v2[\s\S]*\[x\] 3\. both/);
      d.dialog.handleInput(DOWN);
      d.dialog.handleInput(" ");
      d.dialog.handleInput(" ");
      assert.match(d.text(), /\[ \] 2\. v2/, "Space twice unticks");
      d.dialog.handleInput(DOWN);
      d.dialog.handleInput(DOWN);
      d.dialog.handleInput("\r");
      d.type("staging");
      d.dialog.handleInput("\r");
      assert.match(d.text(), /\[x\] Other… — staging[\s\S]*✓ Submit \(3 selected\)/);
      assert.deepEqual(d.answers, [], "Other saves, it doesn't submit");
      d.dialog.handleInput(DOWN);
      d.dialog.handleInput("\r");
      assert.deepEqual(d.answers, ["v1, both, staging"]);
      const empty = open({ question: "Where?", options, multiSelect: true });
      for (let i = 0; i < 9; i++) empty.dialog.handleInput(DOWN);
      empty.dialog.handleInput("\r");
      assert.deepEqual(empty.answers, [], "nothing picked: Submit does nothing");
      empty.dialog.handleInput("\x1b");
      assert.deepEqual(empty.answers, [undefined]);
    });

    it("askInPane shows one dialog at a time and closes on abort", async () => {
      const shown: Array<(answer: string | undefined) => void> = [];
      const ui = { custom: (factory: any) => new Promise((resolve) => { factory({ requestRender() {}, terminal: { rows: 40 } }, {}, {}, resolve); shown.push(resolve as any); }) };
      const first = askInPane(ui as any, { id: "q-1", question: "One?" });
      const controller = new AbortController();
      const second = askInPane(ui as any, { id: "q-2", question: "Two?" }, controller.signal);
      await settle();
      assert.equal(shown.length, 1, "the second waits");
      shown[0]("yes");
      assert.equal(await first, "yes");
      await settle();
      assert.equal(shown.length, 2);
      controller.abort();
      assert.equal(await second, undefined);
    });
  });

  describe("ask_question in the child", () => {
    const ENV = ["PI_SUBAGENT_SESSION", "PI_SUBAGENT_AUTO_EXIT", "PI_SUBAGENT_NAME", "PI_SUBAGENT_AGENT", "PI_SUBAGENT_ORDER", "PI_SUBAGENT_GOAL", "TMUX_PANE", "PATH", "PI_FLOCK_REDUCED_MOTION"];

    /** A repo child with a UI in fake tmux pane %99; tmux calls land in `log`. */
    async function bootUiChild() {
      const dir = mkdtempSync(join(tmpdir(), "pi-u8-"));
      const log = join(dir, "tmux.log");
      writeFileSync(join(dir, "tmux"), `#!/bin/sh\necho "$@" >> ${log}\n`, { mode: 0o755 });
      const saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
      for (const key of ENV) if (key !== "PATH") delete process.env[key];
      process.env.PATH = `${dir}:${saved.PATH}`;
      process.env.PI_SUBAGENT_SESSION = join(dir, "child.jsonl");
      process.env.PI_SUBAGENT_NAME = "api";
      process.env.PI_SUBAGENT_AGENT = "repo";
      process.env.PI_SUBAGENT_ORDER = "wo-7";
      process.env.TMUX_PANE = "%99";
      process.env.PI_FLOCK_REDUCED_MOTION = "1";
      const handlers = new Map<string, Function[]>();
      const tools = new Map<string, any>();
      const widgets = new Map<string, any>();
      const dialogs: Array<{ component: any; resolve: (answer: string | undefined) => void }> = [];
      const ctx = {
        hasUI: true, isIdle: () => true, abort() {}, shutdown() {},
        sessionManager: { getBranch: () => [] },
        ui: {
          setWidget: (key: string, w: any) => widgets.set(key, w), setStatus() {},
          custom: (factory: any) => new Promise((resolve) => {
            dialogs.push({ component: factory({ requestRender() {}, terminal: { rows: 40 } }, {}, {}, resolve), resolve });
          }),
        },
      };
      const fire = (event: string, payload: any = {}) => { for (const fn of handlers.get(event) ?? []) fn(payload, ctx); };
      const mod = await import("../pi-extension/subagents/subagent-done.ts");
      mod.default({
        on: (event: string, fn: Function) => handlers.set(event, [...(handlers.get(event) ?? []), fn]),
        registerShortcut() {}, registerCommand() {}, registerMessageRenderer() {},
        registerTool: (tool: any) => tools.set(tool.name, tool),
        getAllTools: () => [],
        sendUserMessage() {}, sendMessage() {},
      } as any);
      fire("session_start");
      fire("agent_start");
      const theme = { bold: (t: string) => t, fg: (_c: string, t: string) => t, inverse: (t: string) => t };
      const { deliverReports } = await import("../pi-extension/subagents/reports.ts");
      return {
        dir, ctx, dialogs, tools,
        ask: (params: any, context: any = ctx, signal?: AbortSignal) => tools.get("ask_question").execute("q", params, signal, undefined, context),
        card: () => strip(widgets.get("workflow-progress")(null, theme).render(120)).join("\n"),
        phases: () => (existsSync(log) ? readFileSync(log, "utf8") : "").split("\n").map((line) => line.match(/@pi-child-phase (\w+)/)?.[1]).filter(Boolean),
        tmuxLog: () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
        reports: () => { const out: any[] = []; deliverReports(process.env.PI_SUBAGENT_SESSION!, (p) => out.push(p)); return out; },
        askDir: () => join(dir, "child.jsonl.ask.d"),
        cleanup: () => {
          fire("session_shutdown");
          for (const key of ENV) restoreEnvVar(key, saved[key]);
          rmSync(dir, { recursive: true, force: true });
        },
      };
    }

    it("blocks on a dialog in its own pane, returns the answer, publishes question then the previous phase, and notes both ends for the lead", async () => {
      const child = await bootUiChild();
      try {
        const pending = child.ask({ question: "Ship v1 or v2?", audience: "user", options: [{ label: "v1" }, { label: "v2" }] });
        await settle();
        assert.equal(child.dialogs.length, 1, "dialog open in the pane");
        assert.deepEqual(child.phases(), ["ready", "working", "question"]);
        assert.match(child.card(), /\? WAITING FOR ANSWER · wo-7/);
        assert.match(child.card(), /↪ answer the question below/);
        // The bell flashes a tmux message from the child pane.
        for (let i = 0; i < 50 && !child.tmuxLog().includes("display-message"); i++) await new Promise((resolve) => setTimeout(resolve, 20));
        assert.match(child.tmuxLog(), /display-message -t %99 api asks you: Ship v1 or v2\?/);
        assert.deepEqual(child.reports(), [
          { v: 2, re: "wo-7", state: "accepted" },
          { v: 2, re: "wo-7", state: "asked-user", id: "q-1", question: "Ship v1 or v2?", report: "asks YOU in its pane q-1 (re wo-7): Ship v1 or v2?" },
        ]);
        assert.ok(!existsSync(child.askDir()), "not routed through the lead");
        let settled = false;
        void pending.then(() => { settled = true; });
        await settle();
        assert.equal(settled, false, "the tool blocks until answered");
        child.dialogs[0].component.handleInput("\x1b[B");
        child.dialogs[0].component.handleInput("\r");
        const out = await pending;
        assert.equal(out.content[0].text, "User answered: v2");
        assert.deepEqual(out.details, { id: "q-1", re: "wo-7", audience: "user", question: "Ship v1 or v2?", answer: "v2" });
        assert.deepEqual(child.phases(), ["ready", "working", "question", "working"], "back to the phase before the dialog");
        assert.doesNotMatch(child.card(), /answer the question below/);
        assert.deepEqual(child.reports(), [{ v: 2, re: "wo-7", state: "user-answered", id: "q-1", answer: "v2", report: "answered q-1: v2" }]);

        // Esc: the tool says so, and the lead's note records the cancel.
        const cancelled = child.ask({ question: "Free text?", audience: "user" });
        await settle();
        child.dialogs[1].component.handleInput("\x1b");
        assert.equal((await cancelled).content[0].text, "User cancelled the question.");
        assert.deepEqual(child.reports().map(({ state, id, report }) => [state, id, report]), [
          ["asked-user", "q-2", "asks YOU in its pane q-2 (re wo-7): Free text?"],
          ["user-answered", "q-2", "q-2 cancelled by the user"],
        ]);
      } finally {
        child.cleanup();
      }
    });

    it("orchestrator questions stay routed through the lead, even with a UI", async () => {
      const child = await bootUiChild();
      try {
        const out = await child.ask({ question: "Which port?" });
        assert.match(out.content[0].text, /^Question q-1 sent to the orchestrator\./);
        assert.equal(child.dialogs.length, 0);
        assert.equal(readdirSync(child.askDir()).length, 1);
      } finally {
        child.cleanup();
      }
    });

    it("headless: a user question falls back to the lead (today's steer path)", async () => {
      const child = await bootUiChild();
      try {
        const out = await child.ask({ question: "Ship?", audience: "user" }, { hasUI: false });
        assert.match(out.content[0].text, /^Question q-1 sent to the user \(via the orchestrator; this pane has no UI\)\./);
        assert.equal(child.dialogs.length, 0);
        const { deliverQuestions } = await import("../pi-extension/subagents/reports.ts");
        const asked: any[] = [];
        deliverQuestions(join(child.dir, "child.jsonl"), (q) => asked.push(q));
        assert.deepEqual(asked.map(({ id, audience }) => [id, audience]), [["q-1", "user"]]);
        assert.deepEqual(child.reports().filter((r) => r.state !== "accepted"), [], "no pane notes");
      } finally {
        child.cleanup();
      }
    });
  });

  describe("in the lead", () => {
    const makeChild = (dir: string) => ({
      id: "api", name: "api", agent: "repo", task: "", surface: "%pi-test-u8", startTime: Date.now(), interactive: true, persistent: true,
      sessionFile: join(dir, "api.jsonl"), registryDir: join(dir, "artifacts"),
      statusState: createStatusState({ startTimeMs: 0 }),
    });

    function withLead(run: (env: { dir: string; api: any; sentMessages: any[]; renderers: any[]; notes: string[]; tmuxLog: () => string; bells: () => number }) => Promise<void>) {
      return async () => {
        const dir = mkdtempSync(join(tmpdir(), "pi-u8-lead-"));
        const log = join(dir, "tmux.log");
        writeFileSync(join(dir, "tmux"), `#!/bin/sh\necho "$@" >> ${log}\n`, { mode: 0o755 });
        const prev = { path: process.env.PATH, pane: process.env.TMUX_PANE, isTTY: Object.getOwnPropertyDescriptor(process.stdout, "isTTY"), write: process.stdout.write };
        process.env.PATH = `${dir}:${prev.path}`;
        process.env.TMUX_PANE = "%98";
        let bells = 0;
        // Count the bell without writing it into the test runner's output.
        Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
        process.stdout.write = ((chunk: any, ...rest: any[]) => (chunk === "\x07" ? (bells++, true) : prev.write.call(process.stdout, chunk, ...rest))) as any;
        const { api, sentMessages, registeredMessageRenderers } = createMockExtensionApi();
        const handlers = new Map<string, Function>();
        api.on = (event: string, fn: Function) => handlers.set(event, fn);
        (subagentsModule as any).default(api);
        const notes: string[] = [];
        handlers.get("session_start")!({}, { hasUI: true, sessionManager: { getBranch: () => [] }, ui: { setStatus() {}, setWidget() {}, notify: (text: string, level: string) => notes.push(`${level}: ${text}`) } });
        runningMap.clear();
        try {
          await run({ dir, api, sentMessages, renderers: registeredMessageRenderers, notes, tmuxLog: () => (existsSync(log) ? readFileSync(log, "utf8") : ""), bells: () => bells });
        } finally {
          runningMap.clear();
          process.stdout.write = prev.write;
          if (prev.isTTY) Object.defineProperty(process.stdout, "isTTY", prev.isTTY);
          else delete (process.stdout as any).isTTY;
          process.env.PATH = prev.path;
          restoreEnvVar("TMUX_PANE", prev.pane);
          rmSync(dir, { recursive: true, force: true });
        }
      };
    }

    it("shows both notes dim without a turn, and the panel row says to answer in the child's pane", withLead(async ({ dir, sentMessages, renderers }) => {
      const { queueReport } = await import("../pi-extension/subagents/reports.ts");
      const child: any = makeChild(dir);
      runningMap.set(child.id, child);
      queueReport(child.sessionFile, { v: 2, re: "wo-7", state: "asked-user", id: "q-3", question: "Ship v1 or v2?", report: "asks YOU in its pane q-3 (re wo-7): Ship v1 or v2?" });
      testApi.deliverPendingReport(child);
      assert.deepEqual(sentMessages.map(({ message, options }) => [message.customType, message.content, options]), [
        ["subagent_user_question", 'Sub-agent "api": asks YOU in its pane q-3 (re wo-7): Ship v1 or v2?', { triggerTurn: false }],
      ]);
      const { renderer } = renderers.find((entry: any) => entry.name === "subagent_user_question");
      assert.ok(renderer(sentMessages[0].message, {}, {}).render(100).join("").startsWith(`${paletteModule.PALETTE.ready.ansi}  ↪ Sub-agent "api": asks YOU in its pane q-3`), "dim");

      const phases = new Map([[child.surface, "question"]]);
      const lines = strip(testApi.renderFlockPanelLines([child], 120, phases, { flockOn: true, autoApprove: false }));
      assert.ok(lines.some((line) => /asking · q-3 → YOU │$/.test(line)));
      assert.ok(lines.some((line) => /^│   ↳ asks YOU in its pane: "Ship v1 or v2\?" · \/flock → Enter to answer there +│$/.test(line)), lines.join("\n"));
      assert.match(lines.at(-1)!, /^╰ \? api needs your answer · \/flock then Enter ─+╯$/);
      const [row] = testApi.dashboardView([child], { flockOn: true, autoApprove: false }, phases).children;
      assert.deepEqual(row.questions, [{ id: "q-3", re: "wo-7", audience: "user", question: "Ship v1 or v2?", inPane: true }]);

      sentMessages.length = 0;
      queueReport(child.sessionFile, { v: 2, re: "wo-7", state: "user-answered", id: "q-3", answer: "v2", report: "answered q-3: v2" });
      testApi.deliverPendingReport(child);
      assert.deepEqual(sentMessages.map(({ message, options }) => [message.customType, message.content, options]), [
        ["subagent_user_question", 'Sub-agent "api": answered q-3: v2', { triggerTurn: false }],
      ]);
      assert.equal(child.questions.size, 0);
    }));

    it("a question still open in the pane gets a toast and a bell in the lead, never a model steer", withLead(async ({ api, dir, sentMessages, notes, tmuxLog, bells }) => {
      const { queueReport } = await import("../pi-extension/subagents/reports.ts");
      const MIN = 60_000;
      const config = { questionMs: 10 * MIN, orderMs: 15 * MIN };
      const child: any = makeChild(dir);
      runningMap.set(child.id, child);
      queueReport(child.sessionFile, { v: 2, re: "wo-7", state: "asked-user", id: "q-1", question: "Ship?", report: "asks YOU in its pane q-1 (re wo-7): Ship?" });
      testApi.deliverPendingReport(child);
      sentMessages.length = 0;
      const phases = new Map([[child.surface, "question"]]);
      testApi.sendDueReminders(api, 0, phases, config);
      testApi.sendDueReminders(api, 10 * MIN, phases, config);
      testApi.sendDueReminders(api, 30 * MIN, phases, config);
      assert.deepEqual(sentMessages, [], "no steer to the model");
      assert.deepEqual(notes, ['warning: Reminder: "api" has waited 10m for an answer to q-1 (re wo-7). Answer it in its pane: /flock → Enter.']);
      assert.equal(bells(), 1, "one bell");
      // Wait for this message itself: a leaked child-card pulse may also log `display-message -p` focus probes.
      const waits = /display-message -t %98 api still waits for your answer in its pane/;
      for (let i = 0; i < 50 && !waits.test(tmuxLog()); i++) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.match(tmuxLog(), waits);
    }));

    it("orchestrator questions still steer the lead model, and so does a headless child's user question", withLead(async ({ dir, sentMessages, notes }) => {
      const { queueQuestion } = await import("../pi-extension/subagents/reports.ts");
      const child: any = makeChild(dir);
      runningMap.set(child.id, child);
      queueQuestion(child.sessionFile, { v: 2, id: "q-1", audience: "orchestrator", name: "api", agent: "repo", question: "Which port?" });
      queueQuestion(child.sessionFile, { v: 2, id: "q-2", audience: "user", name: "api", agent: "repo", question: "Ship?" });
      testApi.deliverPendingQuestion(child);
      assert.deepEqual(sentMessages.map(({ options }) => options), [{ triggerTurn: true, deliverAs: "steer" }, { triggerTurn: true, deliverAs: "steer" }]);
      assert.match(sentMessages[1].message.content, /ask the user \(ask_user_question\)/);
      assert.deepEqual(notes, ["warning: api asks you: Ship? — /flock then a, or answer in its pane"]);
      assert.ok([...child.questions.values()].every((q: any) => !q.inPane), "routed questions are answered with a");
    }));
  });

  it("the lead-side ask dialog is gone", () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    assert.ok(!existsSync(join(root, "pi-extension/subagents/ask-dialog.ts")));
    for (const file of ["pi-extension/subagents/index.ts", "pi-extension/subagents/flock-command.ts", "pi-extension/subagents/flock-dashboard.ts", "README.md", "PROTOCOL.md"]) {
      assert.doesNotMatch(readFileSync(join(root, file), "utf8"), /ask-dialog|askDialog|PI_FLOCK_ASK_DIALOG/, file);
    }
  });
});

describe("shared frame, child card and dashboard goal/recap (U-7)", () => {
  const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

  it("frame: every line is exactly the width, ANSI-safe, cut with …", async () => {
    const { frameBox, frameRow } = await import("../pi-extension/subagents/frame.ts");
    const coloured = `${paletteModule.PALETTE.working.ansi}a coloured title that is long${paletteModule.RESET}`;
    for (const width of [1, 2, 3, 4, 5, 10, 20, 47, 120]) {
      const lines = frameBox({ title: coloured, right: "~/workspace/api", body: [" ◎ a goal that is far too long to fit in a narrow pane", [" left", "right "], ""], hint: "/flock", hintRight: "tools" }, width);
      assert.equal(lines.length, 5, `width ${width}`);
      for (const line of lines) assert.equal(visibleWidth(line), width, `width ${width}: ${JSON.stringify(strip(line))}`);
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
    try {
      for (const phase of Object.keys(PALETTE) as Array<keyof typeof PALETTE>) {
        for (const withRecap of [true, false]) {
          const { api } = createMockExtensionApi();
          const handlers = new Map<string, Function>();
          api.on = (key: string, handler: Function) => handlers.set(key, handler);
          let widget: any;
          const tui = { terminal: { rows: 40 }, requestRender() {} };
          const next = phase === "question" ? { full: "Waiting for an answer · type it here", short: "answer here" } : undefined;
          registerProgress(api, () => ({ title: phase.toUpperCase(), glyph: PALETTE[phase].glyph, color: "accent", phase, identity: "◆5 api", order: "wo-7", location: "~/workspace/api", objective: "Ship the frame", summary: "api", ...(next ? { next } : {}) }), { compact: "auto" });
          handlers.get("session_start")!({}, { hasUI: true, sessionManager: { getBranch: () => (withRecap ? [recap] : []) }, ui: { setWidget: (_k: string, f: Function) => { widget = f(tui, theme); } } });
          const full = widget.render(100);
          const plain = full.map(strip);
          assert.ok(full.every((line: string) => visibleWidth(line) === 100), phase);
          assert.match(plain[0], new RegExp(`^╭ ◆5 api · \\${PALETTE[phase].glyph} ${phase.toUpperCase()} · wo-7 ─+ ~/workspace/api ╮$`), phase);
          assert.ok(full[0].includes(`${PALETTE[phase].ansi}${PALETTE[phase].glyph} ${phase.toUpperCase()}`), `${phase} colour`);
          assert.match(plain[1], /^│ ◎ Ship the frame +│$/);
          assert.match(plain[2], withRecap ? /^│ ↳ 5m ago · Frame shared, tests green +│$/ : /^│ ↳ No recap yet · \/recap +│$/);
          if (next) assert.match(plain[3], /^│ ↪ Waiting for an answer · type it here +│$/);
          assert.match(plain.at(-1), next ? /^╰ answer here ─+╯$/ : /^╰ \/flock ─+╯$/);
          assert.equal(plain.length, next ? 5 : 4);
          assert.ok(!full.join("").includes("toolPendingBg"));

          tui.terminal.rows = 12;
          const compact = widget.render(60);
          assert.equal(compact.length, 1);
          assert.equal(visibleWidth(compact[0]), 60);
          assert.match(strip(compact[0]), next ? /^╭ \? ◆5 api · wo-7 · answer here ─+╮$/ : new RegExp(`^╭ \\${PALETTE[phase].glyph} ◆5 api · wo-7 · Ship the frame ─+╮$`), phase);
          for (const width of [3, 20]) assert.equal(visibleWidth(widget.render(width)[0]), width);
          handlers.get("session_shutdown")!({}, {});
        }
      }
    } finally {
      restoreEnvVar("PI_FLOCK_REDUCED_MOTION", saved);
    }
  });

  it("recap reader: picks the last ac-recap entry, reads only new bytes, and is throttled to 10s per child", async () => {
    const { readRecapUpdate } = await import("../pi-extension/subagents/progress.ts");
    const dir = mkdtempSync(join(tmpdir(), "recap-"));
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

    const testApi = (subagentsModule as any).__test__;
    const agent: any = { sessionFile: file };
    await testApi.refreshRecaps([agent], 100_000);
    assert.equal(agent.recapCursor.recap.text, "third");
    writeFileSync(file, readFileSync(file, "utf8") + entry("fourth", 4));
    await testApi.refreshRecaps([agent], 109_999);
    assert.equal(agent.recapCursor.recap.text, "third", "throttled");
    await testApi.refreshRecaps([agent], 110_000);
    assert.equal(agent.recapCursor.recap.text, "fourth");
    // A missing file never throws.
    await testApi.refreshRecaps([{ sessionFile: join(dir, "missing.jsonl") }], 0);
    rmSync(dir, { recursive: true, force: true });
  });

  it("dashboard: the selected child shows its goal (surviving a reload via orders.json) and recap", async () => {
    const testApi = (subagentsModule as any).__test__;
    const { FlockDashboard } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const dir = mkdtempSync(join(tmpdir(), "dash-goal-"));
    const sessionFile = join(dir, "api.jsonl");
    const now = Date.now();
    const make = () => ({ id: "c1", name: "api", task: "", agent: "repo", surface: "%5", cwd: "/tmp/api", startTime: now, sessionFile, interactive: true, statusState: createStatusState({ startTimeMs: now }) });
    const first = make();
    testApi.setOrderState(first, "wo-1", "queued", "Goal: Find the test command\nScope: read only");
    testApi.setOrderState(first, "wo-1", "accepted");
    testApi.setOrderState(first, "wo-1", "reported");
    testApi.setOrderState(first, "wo-2", "queued", "[orchestrator order wo-2]\nGoal: Ship the frame\nContext: x");
    // Queued orders are not the child's goal yet.
    assert.equal(testApi.dashboardView([first], { flockOn: true, autoApprove: false }, new Map()).children[0].goal, "Find the test command");
    testApi.setOrderState(first, "wo-2", "accepted");
    testApi.setOrderState(first, "wo-3", "queued", "no goal line");
    testApi.setOrderState(first, "wo-3", "accepted");
    const saved = JSON.parse(readFileSync(`${sessionFile}.orders.json`, "utf8"));
    assert.deepEqual(saved, { "wo-1": { state: "reported", goal: "Find the test command" }, "wo-2": { state: "accepted", goal: "Ship the frame" }, "wo-3": "accepted" });

    // Reload: a fresh RunningSubagent restores orders and goals from orders.json.
    const reloaded: any = make();
    writeFileSync(sessionFile, JSON.stringify({ type: "custom", customType: "ac-recap", timestamp: new Date(now - 3 * 60_000).toISOString(), data: { text: "Card framed; dashboard next" } }) + "\n");
    await testApi.refreshRecaps([reloaded], now);
    const view = testApi.dashboardView([reloaded], { flockOn: true, autoApprove: false }, new Map());
    assert.equal(view.children[0].goal, "Ship the frame");
    assert.deepEqual(view.children[0].recap, { text: "Card framed; dashboard next", age: "3m ago" });
    assert.equal(view.children[0].order, "wo-3");

    const dashboard = new FlockDashboard({ requestRender() {}, terminal: { rows: 40 } }, () => view, () => {});
    const lines = dashboard.render(120).map(strip);
    assert.ok(lines.some((line) => /goal +◎ Ship the frame/.test(line)), lines.join("\n"));
    assert.ok(lines.some((line) => /recap +↳ 3m ago · Card framed; dashboard next/.test(line)), lines.join("\n"));
    const bare = new FlockDashboard({ requestRender() {}, terminal: { rows: 40 } }, () => ({ ...view, children: [{ ...view.children[0], goal: undefined, recap: undefined }] }), () => {});
    const bareLines = bare.render(120).map(strip).join("\n");
    assert.doesNotMatch(bareLines, /goal +◎/);
    assert.match(bareLines, /recap +↳ No recap yet/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads older orders.json files that store bare states", () => {
    const testApi = (subagentsModule as any).__test__;
    const dir = mkdtempSync(join(tmpdir(), "orders-old-"));
    const sessionFile = join(dir, "s.jsonl");
    writeFileSync(`${sessionFile}.orders.json`, JSON.stringify({ "wo-1": "reported", "wo-2": "accepted", "wo-3": "bogus" }));
    const running: any = { sessionFile };
    assert.deepEqual([...testApi.childOrders(running)], [["wo-1", "reported"], ["wo-2", "accepted"]]);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("lead role and mutation nudge (LD-1, LD-3, LD-7)", async () => {
  const { classifyLeadCall, createLeadEditCounter, gitRootOf, isAllowedChange, leadRoleSection, LEAD_ROLE, registerLeadRole } = await import("../pi-extension/subagents/lead-role.ts");
  const { registerGoal } = await import("../pi-extension/subagents/goal.ts");
  const rootOf = (path: string) => ["/r/api", "/r/web"].find((root) => path === root || path.startsWith(`${root}/`));
  const classify = (tool: string, input: any) => classifyLeadCall(tool, typeof input === "string" ? { command: input } : input, "/r/api", rootOf)
    .map(({ action, repo }: any) => `${action} ${repo}`);

  it("classifies the lead's mutating calls per repo, with no false positives", () => {
    const table: Array<[string, any, string[]]> = [
      ["bash", "git status", []],
      ["bash", "git log --oneline | head -5", []],
      ["bash", "grep -rn 'a > b' src", []],
      ["bash", "grep -rn foo src 2>/dev/null", []],
      ["bash", "grep -rn foo src > /tmp/hits", []],
      ["bash", "echo hi > /tmp/x", []],
      ["bash", "npm test 2>&1 | tail -5", []],
      ["bash", "rm -rf /tmp/scratch 2>&1", []],
      ["bash", "sed -n 's/a/b/p' x.ts", []],
      ["bash", "cp /r/api/a /tmp/b", []],
      ["bash", "npm test && echo done &> /dev/null", []],
      ["bash", "cat > /r/web/file <<'EOF'\nx > /r/api/other\nEOF", ["redirect /r/web"]],
      ["bash", "cat > notes.md", ["redirect /r/api"]],
      ["bash", "echo x >> CHANGELOG.md", ["redirect /r/api"]],
      ["bash", "git commit -m 'a; b > c'", []],
      ["bash", "cd /r/web && git apply /tmp/p.diff", ["apply /r/web"]],
      ["bash", "git -C /r/web -c x=y apply /tmp/p.diff", ["apply /r/web"]],
      ["bash", "sed -i '' 's/a/b/' /r/web/x.ts", ["sed /r/web"]],
      ["bash", "cp /tmp/a /r/web/b", ["cp /r/web"]],
      ["bash", "mv a b", ["mv /r/api"]],
      ["bash", "rm x.ts", ["rm /r/api"]],
      ["bash", "npm version patch; pnpm publish", ["version /r/api", "publish /r/api"]],
      ["bash", "echo x | tee /r/web/a.txt", ["tee /r/web"]],
      ["bash", "cat a | tee -a notes.md /tmp/log", ["tee /r/api"]],
      ["bash", "echo x | tee /tmp/log", []],
      ["edit", { path: "/r/web/a.ts" }, ["edit /r/web"]],
      ["write", { path: "notes.md" }, ["write /r/api"]],
      ["write", { path: "/tmp/x" }, []],
      ["read", { path: "/r/web/a.ts" }, []],
      ["subagent", { agent: "repo", cwd: "/r/web" }, []],
    ];
    for (const [tool, input, expected] of table) assert.deepEqual(classify(tool, input), expected, `${tool} ${JSON.stringify(input)}`);
  });

  it("finds the git root through a .git dir or file", () => {
    const dir = mkdtempSync(join(tmpdir(), "lead-root-"));
    try {
      mkdirSync(join(dir, "repo", ".git"), { recursive: true });
      mkdirSync(join(dir, "worktree"));
      writeFileSync(join(dir, "worktree", ".git"), "gitdir: x");
      assert.equal(gitRootOf(join(dir, "repo", "src", "new.ts")), join(dir, "repo"));
      assert.equal(gitRootOf(join(dir, "worktree", "a")), join(dir, "worktree"));
      assert.equal(gitRootOf(join(dir, "loose", "a")), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counts real source edits, not the lead's own merge, cleanup and bookkeeping", () => {
    const counted = (tool: string, input: any) =>
      classifyLeadCall(tool, typeof input === "string" ? { command: input } : input, "/r/api", rootOf)
        .filter((change: any) => !isAllowedChange(change))
        .map(({ action, repo }: any) => `${action} ${repo}`);
    const backlogScript = "python3 - <<'EOF'\nfrom pathlib import Path\np = Path('BACKLOG.md')\np.write_text(p.read_text().replace('- [ ] UX-1', '- [x] UX-1'))\nEOF";
    const table: Array<[string, any, string[]]> = [
      ["bash", "git merge --no-ff nudge-scope -m 'Merge nudge-scope: lead nudge scope'", []],
      ["bash", "git add BACKLOG.md CHANGELOG.md && git commit -m 'Log UX-1'", []],
      ["bash", "git commit -F - <<'EOF'\nLog UX-1\n\nsee a.ts > b.ts\nEOF", []],
      ["bash", "git push origin main", []],
      ["bash", "git -C /r/web tag v0.2.0 && git -C /r/web push --tags", []],
      ["bash", "git worktree remove .worktrees/nudge-scope-720b8df9 && git branch -d nudge-scope", []],
      ["bash", "git worktree prune", []],
      ["bash", "git checkout main && git pull --ff-only", []],
      ["bash", "rm -f /r/api/.worktrees/nudge-scope-720b8df9/node_modules", []],
      ["bash", "cd .worktrees/child-card-1 && rm -f node_modules", []],
      ["bash", backlogScript, []],
      ["bash", `python3 -c "open('BACKLOG.md', 'a').write('x')"`, []],
      ["bash", "cat >> BACKLOG.md <<'EOF'\n- [x] UX-1\nEOF", []],
      ["bash", "sed -i '' 's/\\[ \\]/[x]/' BACKLOG.md", []],
      ["edit", { path: "/r/api/CHANGELOG.md" }, []],
      ["write", { path: "/r/web/BACKLOG.md" }, []],
      ["edit", { path: "/r/api/src/a.ts" }, ["edit /r/api"]],
      ["write", { path: "/r/web/config.json" }, ["write /r/web"]],
      ["bash", "sed -i 's/a/b/' src/a.ts", ["sed /r/api"]],
      ["bash", "echo 'export {}' > src/a.ts", ["redirect /r/api"]],
      ["bash", "git apply /tmp/fix.diff", ["apply /r/api"]],
      ["bash", "git checkout -- src/a.ts", ["checkout /r/api"]],
      ["bash", "git restore src/a.ts", ["restore /r/api"]],
      ["bash", "rm src/old.ts", ["rm /r/api"]],
      ["bash", "rm -rf node_modules", ["rm /r/api"]],
      ["bash", backlogScript.replaceAll("BACKLOG.md", "src/a.ts"), ["python3 /r/api"]],
      ["bash", "cd /r/web && node -e \"require('fs').writeFileSync('src/b.ts', '')\"", ["node /r/web"]],
      ["bash", "python3 - <<'EOF'\nprint(open('src/a.ts').read())\nEOF", []],
    ];
    for (const [tool, input, expected] of table) assert.deepEqual(counted(tool, input), expected, `${tool} ${JSON.stringify(input)}`);
  });

  it("allows lead bookkeeping and lead-may items", () => {
    assert.equal(isAllowedChange({ action: "edit", repo: "/r/api", file: "/r/api/CHANGELOG.md" }), true);
    assert.equal(isAllowedChange({ action: "redirect", repo: "/r/api", file: "/r/api/BACKLOG.md" }), true);
    assert.equal(isAllowedChange({ action: "rm", repo: "/r/api/.worktrees/x", file: "/r/api/.worktrees/x/node_modules" }), true);
    assert.equal(isAllowedChange({ action: "rm", repo: "/r/api/.worktrees/x", file: "/r/api/.worktrees/x/src/a.ts" }), false);
    assert.equal(isAllowedChange({ action: "push", repo: "/r/api" }), false);
    assert.equal(isAllowedChange({ action: "push", repo: "/r/api" }, ["Push"]), true);
    assert.equal(isAllowedChange({ action: "edit", repo: "/r/web", file: "/r/web/a.ts" }, ["web"]), true);
    assert.equal(isAllowedChange({ action: "edit", repo: "/r/web", file: "/r/web/a.ts" }, ["api"]), false);
  });

  it("nudges on the 3rd counted change per repo, then every 3 more", () => {
    const counter = createLeadEditCounter();
    const edit = (repo: string) => [{ action: "edit", repo, file: `${repo}/a.ts` }];
    assert.deepEqual(counter.record(edit("/r/api")), []);
    assert.deepEqual(counter.record(edit("/r/api")), []);
    assert.deepEqual(counter.record(edit("/r/web")), []);
    assert.deepEqual(counter.record([{ action: "edit", repo: "/r/api", file: "/r/api/BACKLOG.md" }, { action: "edit", repo: "/r/api", file: "/r/api/CHANGELOG.md" }]), []);
    assert.deepEqual(counter.record(edit("/r/api"), ["web"]), [{ repo: "/r/api", count: 3 }]);
    assert.deepEqual(counter.record(edit("/r/web"), ["web"]), []);
    assert.equal(counter.label(), "lead edits: api 3 · web 1");
    // One call with several changes in one repo counts once.
    assert.deepEqual(counter.record([...edit("/r/api"), { action: "apply", repo: "/r/api" }]), []);
    counter.record(edit("/r/api"));
    assert.deepEqual(counter.record(edit("/r/api")), [{ repo: "/r/api", count: 6 }]);
    counter.reset();
    assert.equal(counter.label(), undefined);
  });

  it("states the lead role with lead-may", () => {
    assert.equal(leadRoleSection(), LEAD_ROLE);
    assert.match(LEAD_ROLE, /^Lead role: recon \(read-only\), plan, delegate, review, merge, release, deploy\./);
    assert.match(leadRoleSection(["push", "deploy-repo"]), /also allows the lead \(JSON data\): \["push","deploy-repo"\]$/);
  });

  it("simulated lead turn: 3 writes into another repo give one nudge; a subagent call gives none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lead-turn-"));
    const other = join(dir, "deploy");
    mkdirSync(join(other, ".git"), { recursive: true });
    const handlers = new Map<string, Function[]>();
    const sent: any[] = [];
    const notes: string[] = [];
    const entries: any[] = [{ type: "custom", customType: "pi-orchestrator-goal", data: { objective: "ship it", criteria: [], status: "active", leadMay: ["push"] } }];
    const pi: any = {
      on: (name: string, handler: Function) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
      sendMessage: (message: any, options: any) => sent.push({ message, options }),
    };
    let flockOn = true;
    const fire = async (name: string, event: any) => {
      const results = [];
      for (const handler of handlers.get(name) ?? []) results.push(await handler(event, ctx));
      return results;
    };
    const ctx: any = { cwd: dir, hasUI: true, sessionManager: { getBranch: () => entries }, ui: { notify: (text: string) => notes.push(text) } };
    try {
      registerGoal(pi);
      const leadRole = registerLeadRole(pi, () => flockOn);
      await fire("session_start", {});
      const prompt = async () => {
        const options = { sections: {} as Record<string, string> };
        await fire("before_agent_start", { systemPromptOptions: options });
        return options.sections;
      };
      const sections = await prompt();
      assert.match(sections.orchestrator_goal, /ship it/);
      assert.match(sections.flock_lead_role, /^Lead role:/);
      assert.match(sections.flock_lead_role, /\["push"\]/);

      for (const name of ["a.yaml", "b.yaml", "c.yaml"]) {
        const results = await fire("tool_call", { toolName: "write", toolCallId: name, input: { path: join(other, name), content: "x" } });
        assert.ok(results.every((result) => result === undefined), "never blocks");
      }
      assert.equal(sent.length, 1);
      assert.deepEqual(sent[0].options, { triggerTurn: false, deliverAs: "steer" });
      assert.equal(sent[0].message.content, `You've made 3 changes in ${other}. Per the lead role, delegate this to a \`repo\` child (subagent) instead of continuing.`);
      assert.deepEqual(notes, [sent[0].message.content]);
      assert.equal(leadRole.editsLabel(), "lead edits: deploy 3");

      await fire("tool_call", { toolName: "subagent", toolCallId: "s1", input: { agent: "repo", cwd: other, task: "Goal: deploy repo" } });
      await fire("tool_call", { toolName: "bash", toolCallId: "p1", input: { command: `git -C ${other} push` } });
      assert.equal(sent.length, 1);

      await fire("session_start", {});
      assert.equal(leadRole.editsLabel(), undefined);
      flockOn = false;
      assert.equal((await prompt()).flock_lead_role, undefined);
      await fire("tool_call", { toolName: "write", toolCallId: "d", input: { path: join(other, "d.yaml") } });
      assert.equal(leadRole.editsLabel(), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("dashboard top shows lead-may and lead edits", async () => {
    const { FlockDashboard } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const strip = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "");
    const view = { title: "FLOCK", flockOn: true, autoApprove: false, children: [], leadEdits: "lead edits: deploy 3", goal: { objective: "ship it", criteria: [], status: "active", leadMay: ["push", "deploy"] } };
    const lines = new FlockDashboard({ requestRender() {}, terminal: { rows: 40 } }, () => view, () => {}).render(100).map(strip).join("\n");
    assert.match(lines, /Lead may also: push, deploy/);
    assert.match(lines, /lead edits: deploy 3/);
  });

  it("stores lead-may on the goal and shows it", async () => {
    const { runGoal } = await import("../pi-extension/subagents/goal.ts");
    const entries: any[] = [];
    const notes: string[] = [];
    const api: any = { appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }) };
    const ctx: any = { hasUI: false, sessionManager: { getBranch: () => entries }, ui: { notify: (text: string) => notes.push(text), confirm: async () => true } };
    await runGoal(api, ctx, "lead-may", "push");
    assert.match(notes.at(-1)!, /No goal/);
    await runGoal(api, ctx, "set", "ship it");
    await runGoal(api, ctx, "lead-may", "push, deploy-repo ,");
    assert.deepEqual(entries.at(-1).data.leadMay, ["push", "deploy-repo"]);
    await runGoal(api, ctx, "show");
    assert.match(notes.at(-1)!, /Lead may also: push, deploy-repo/);
    await runGoal(api, ctx, "set", "ship more");
    assert.deepEqual(entries.at(-1).data, { objective: "ship more", criteria: [], status: "active", leadMay: ["push", "deploy-repo"] });
    await runGoal(api, ctx, "lead-may", "none");
    assert.deepEqual(entries.at(-1).data.leadMay, []);
    await runGoal(api, ctx, "clear");
    assert.equal(entries.at(-1).data, null);
  });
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
  const testApi = (subagentsModule as any).__test__;
  const runningMap = testApi.runningSubagents as Map<string, any>;
  // The tool paths check for tmux before approval; without it those cases are skipped.
  const tmuxInstalled = spawnSync("sh", ["-c", "command -v tmux"]).status === 0;
  const hasTmux = () => tmuxInstalled;

  beforeEach(() => {
    root = testApi.canonicalDir(mkdtempSync(join(tmpdir(), "pi-lead-spawn-")));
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
  async function runTool(toolName: string, params: Record<string, unknown>, opts: { approve?: boolean; goal?: object; cwd?: string } = {}) {
    const { api, registeredTools } = createMockExtensionApi();
    api.getActiveTools = () => ["subagent"];
    (subagentsModule as any).default(api);
    const tool = registeredTools.find((t) => t.name === toolName);
    const sessionDir = join(root, "lead-sessions");
    mkdirSync(sessionDir, { recursive: true });
    const previews: string[] = [];
    const branch = opts.goal ? [{ type: "custom", customType: "pi-orchestrator-goal", data: opts.goal }] : [];
    const ctx = {
      cwd: opts.cwd ?? root, hasUI: true,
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

  it("defaults the workspace root to ~/workspace", async () => {
    const { workspaceRoot } = await checkout();
    delete process.env.PI_FLOCK_WORKSPACE;
    assert.equal(workspaceRoot(), testApi.canonicalDir(join(homedir(), "workspace")));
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
    assert.deepEqual(lines.slice(0, 4), ["Profile: repo", `Clone: ${url} → ${join(root, "workspace", "brand-new")}`, `Directory: ${join(root, "workspace", "brand-new")}`, EMPTY_REPO_PREVIEW]);
    assert.equal(existsSync(join(root, "workspace", "brand-new")), false, "nothing is cloned before approval");
  });

  it("builds the preview lines with a home-relative clone path, worktree note and read-first list", async () => {
    const { launchPreviewLines, EMPTY_REPO_PREVIEW } = await checkout();
    const clonePath = join(homedir(), "workspace", "svc");
    assert.deepEqual(launchPreviewLines({ agent: "repo", directory: clonePath, clone: "git@example.com:g/svc.git", clonePath, empty: true, isolate: false, readFirst: ["/notes/handoff.md", "/notes/handoff.md"] }), [
      "Profile: repo",
      "Clone: git@example.com:g/svc.git → ~/workspace/svc",
      "Directory: ~/workspace/svc",
      EMPTY_REPO_PREVIEW,
      "Read first:",
      "  /notes/handoff.md",
    ]);
    assert.deepEqual(launchPreviewLines({ agent: "repo", directory: "/r", intent: "api", empty: false, isolate: true, readFirst: [] }), [
      "Profile: repo", "Directory: /r", "Intent: api", "Creates a branch and Git worktree under the main checkout’s .worktrees/ from committed HEAD.",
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
    const texts = readFileSync(`${sessionFile}.inbox`, "utf8").trim().split("\n").map((line) => JSON.parse(line).text);
    assert.deepEqual(texts, [`Goal: next\n\nRead these first:\n- ${notes}`, "fyi", "yes", "Goal: paused goal"]);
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

describe("Pi extension loader", () => {
  const extensionDir = fileURLToPath(new URL("../pi-extension/subagents/", import.meta.url));

  it("no cross-module `export let` under pi-extension/subagents", () => {
    // Pi's loader (jiti interopDefault) memoizes imported bindings on first read, so `export let` writes never reach importers.
    const offenders = readdirSync(extensionDir, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts"))
      .flatMap((file) => readFileSync(join(extensionDir, file), "utf8").split("\n")
        .map((line, i) => (/^\s*export\s+(let|var)\s/.test(line) ? `${file}:${i + 1}: ${line.trim()}` : null))
        .filter((hit): hit is string => hit !== null));
    assert.deepEqual(offenders, []);
  });

  // Pi's bundled install, if any: the loader under test lives there, not in node_modules.
  const piBundle = (() => {
    try {
      const install = join(homedir(), ".pi", "agent", "install");
      const version = readFileSync(join(install, "current-version"), "utf8").trim();
      const bundle = join(install, "releases", version, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "index.js");
      return existsSync(bundle) ? bundle : undefined;
    } catch {
      return undefined;
    }
  })();

  it("session_start sets the flock-panel widget when loaded through Pi's own loader", { skip: piBundle ? false : "no bundled Pi install under ~/.pi/agent/install" }, () => {
    // A subprocess, so the second module copy cannot take over this process's globals (poll abort, child count).
    const script = `
      const { discoverAndLoadExtensions } = await import(${JSON.stringify(piBundle)});
      const [extensionPath, cwd, agentDir] = process.argv.slice(1);
      const { extensions, errors, runtime } = await discoverAndLoadExtensions([extensionPath], cwd, agentDir);
      if (errors.length) throw new Error(JSON.stringify(errors));
      let active = ["read"];
      Object.assign(runtime, { getActiveTools: () => active, setActiveTools: (names) => { active = names; }, getAllTools: () => [], appendEntry() {}, sendMessage() {} });
      const widgets = [];
      const ctx = { hasUI: true, cwd, ui: { setStatus() {}, setWidget: (key, widget) => widget && widgets.push(key), notify() {} }, sessionManager: { getBranch: () => [] } };
      for (const handler of extensions[0].handlers.get("session_start")) await handler({ type: "session_start" }, ctx);
      console.log(JSON.stringify(widgets));
      process.exit(0);
    `;
    const cwd = createTestDir();
    try {
      const run = spawnSync(process.execPath, ["--input-type=module", "-e", script, join(extensionDir, "index.ts"), cwd, join(cwd, "agent")], {
        cwd, encoding: "utf8", timeout: 60_000, env: { ...process.env, PI_CODING_AGENT_DIR: join(cwd, "agent") },
      });
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(JSON.parse(run.stdout.trim().split("\n").at(-1)!), ["flock-panel"]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
