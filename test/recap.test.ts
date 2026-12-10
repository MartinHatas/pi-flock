// recap.ts and recap-context.ts: config, transcript, idle scheduling, cancellation and the /flock recap command.
import "./hermetic-env.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { buildTranscript, formatRecap, loadRecapConfig } from "../pi-extension/subagents/recap-context.ts";
import { registerRecap } from "../pi-extension/subagents/recap.ts";
import { PROGRESS_CHANGED } from "../pi-extension/subagents/progress.ts";
import { flockEvents } from "../pi-extension/subagents/events.ts";

const success = () => ({ stopReason: "stop", content: [{ type: "text", text: "Goal complete; review the change." }] });
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("recap config (recap.local.json)", () => {
  function fixture(t: TestContext, text?: string) {
    const directory = mkdtempSync(join(tmpdir(), "recap-config-test-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, "recap.local.json");
    if (text !== undefined) writeFileSync(path, text);
    return { path, directory };
  }

  it("a missing config leaves the defaults", (t) => {
    assert.deepEqual(loadRecapConfig(fixture(t).path), {});
  });

  it("model ids can include slashes and the delay boundaries are accepted", (t) => {
    for (const idleDelaySeconds of [1, 86_400]) {
      const config = { model: "example-provider/team/model", idleDelaySeconds };
      assert.deepEqual(loadRecapConfig(fixture(t, JSON.stringify(config)).path), config);
    }
  });

  it("an omitted or null model selects the session model", (t) => {
    for (const config of [{}, { model: null }, { idleDelaySeconds: 60 }] as any[]) {
      const loaded = loadRecapConfig(fixture(t, JSON.stringify(config)).path);
      assert.equal(loaded.model, undefined);
      assert.equal(loaded.idleDelaySeconds, config.idleDelaySeconds);
    }
  });

  it("rejects invalid configs", (t) => {
    for (const config of [null, [], "text", { model: "" }, { model: "missing-provider" }, { model: "/model" },
      { model: "provider/" }, { model: 123 }, { model: "provider/model name" }, { model: "provider/model\x1b[31m" },
      { idleDelaySeconds: 0 }, { idleDelaySeconds: -1 }, { idleDelaySeconds: 1.5 }, { idleDelaySeconds: 86_401 },
      { idleDelaySeconds: "60" }, { idleDelaySeconds: null }]) {
      assert.throws(() => loadRecapConfig(fixture(t, JSON.stringify(config)).path), undefined, JSON.stringify(config));
    }
  });

  it("reports malformed JSON and unreadable files instead of ignoring them", (t) => {
    const { path, directory } = fixture(t, "{not JSON}");
    assert.throws(() => loadRecapConfig(path), /Cannot read or parse/);
    assert.throws(() => loadRecapConfig(directory), /Cannot read or parse/);
  });
});

describe("recap transcript and display text", () => {
  const message = (role: string, content: unknown, extra = {}) => ({ sourceEntry: { type: "message" }, messages: [{ role, content, ...extra }] }) as any;

  it("reads projected text and summaries, not tools, images, thinking or system messages", () => {
    const transcript = buildTranscript([
      message("system", "private instructions"),
      { sourceEntry: { type: "compaction", summary: "Earlier goal" }, messages: [] } as any,
      message("user", [{ type: "text", text: "Current request" }, { type: "image", data: "image bytes" }]),
      message("assistant", [
        { type: "thinking", thinking: "private thoughts" },
        { type: "toolCall", name: "bash", arguments: { command: "private command" } },
        { type: "text", text: "Confirmed progress" },
      ], { stopReason: "stop" }),
      message("toolResult", [{ type: "text", text: "private tool output" }]),
      message("assistant", [{ type: "text", text: "unfinished work" }], { stopReason: "aborted" }),
      { sourceEntry: { type: "branch_summary", summary: "Branch decision" }, messages: [] } as any,
    ]);
    assert.equal(transcript, "Earlier context: Earlier goal\n\nuser: Current request\n\nassistant: Confirmed progress\n\nEarlier context: Branch decision");
  });

  it("an empty projection gives no transcript", () => {
    assert.equal(buildTranscript([{ sourceEntry: { type: "message" }, messages: [] } as any]), "");
  });

  it("a large transcript keeps the beginning and the latest progress within 12000 characters", () => {
    const transcript = buildTranscript([
      message("user", "Original goal"),
      message("assistant", [{ type: "text", text: "x".repeat(20_000) }], { stopReason: "stop" }),
      message("user", "Latest request"),
    ]);
    assert.equal(transcript.length, 12_000);
    assert.ok(transcript.startsWith("user: Original goal"));
    assert.ok(transcript.endsWith("user: Latest request"));
    assert.ok(transcript.includes("[Middle of conversation omitted]"));
  });

  it("includes child reports and questions, not routine status", () => {
    const entry = (customType: string, content: string) => ({ sourceEntry: { type: "custom_message", customType, content }, messages: [] }) as any;
    assert.equal(buildTranscript([
      entry("subagent_report", "api: tests passed"),
      entry("subagent_status", "api waiting"),
      entry("subagent_question", "ui: which contract?"),
    ]), "Child-reported progress: api: tests passed\n\nChild question: ui: which contract?");
  });

  it("includes the pinned goal without a chat turn", () => {
    assert.match(buildTranscript([], { objective: "Ship the contract", status: "active", criteria: ["Both repos pass"] }), /^Pinned goal: .*Both repos pass/);
  });

  it("display text drops terminal sequences and collapses whitespace", () => {
    assert.equal(formatRecap("\x1b[31mGoal\x1b[0m\n\tNext\x07"), "Goal Next");
    assert.equal(formatRecap("\x1b]0;untrusted title\x07Ready"), "Ready");
    assert.equal(formatRecap("\x1b]8;;https://example.invalid\x1b\\Ready\x1b]8;;\x1b\\"), "Ready");
    assert.equal(formatRecap("Ready\x1b]0;unfinished title"), "Ready");
    assert.equal(formatRecap(" \n\t"), "");
  });

  it("caps the recap at 400 characters, cut at a word boundary", () => {
    const recap = formatRecap("Progress complete. ".repeat(60));
    assert.ok(Array.from(recap).length <= 400);
    assert.ok(recap.endsWith("complete.…") || recap.endsWith("Progress…"));
    const unbroken = formatRecap("😀".repeat(500));
    assert.equal(Array.from(unbroken).length, 400);
    assert.equal(unbroken, "😀".repeat(399) + "…");
  });
});

type Options = {
  users?: number; thinking?: string; mode?: string; provider?: string; idle?: boolean; pending?: boolean; draft?: string;
  recapModel?: any; result?: (...args: any[]) => Promise<any>; config?: unknown; configText?: string;
  auto?: string; delay?: string; childAgent?: string;
};

/** registerRecap on a fake Pi: records model calls, notices, entries and panel refreshes. */
function harness(t: TestContext, options: Options = {}) {
  const handlers = new Map<string, Function>();
  const listeners = new Set<(data: string) => void>();
  const calls: any[][] = [];
  const notices: Array<{ message: string; level: string }> = [];
  let refreshes = 0;
  const entries: any[] = [];
  for (let i = 0; i < (options.users ?? 3); i++) {
    entries.push({ type: "message", message: { role: "user", content: `Goal ${i}` } });
    entries.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `Progress ${i}` }], stopReason: "stop" } });
  }
  const pi: any = {
    on: (event: string, handler: Function) => handlers.set(event, handler),
    registerCommand: () => assert.fail("recap has no command of its own; it is /flock recap"),
    getThinkingLevel: () => options.thinking ?? "high",
    setModel: () => assert.fail("recap must not change the session model"),
    sendUserMessage: () => assert.fail("recap must not start an agent turn"),
    sendMessage: () => assert.fail("recap must not enter model context"),
    appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data, timestamp: new Date().toISOString() }),
    events: { emit: (name: string) => { if (name === PROGRESS_CHANGED) refreshes++; }, on: () => () => {} },
  };
  const ctx: any = {
    mode: options.mode ?? "tui",
    model: { provider: options.provider ?? "example-provider", id: "workspace-model", reasoning: true },
    isIdle: () => options.idle ?? true,
    hasPendingMessages: () => options.pending ?? false,
    sessionManager: {
      getBranch: () => entries,
      buildSessionProjection: () => ({
        entries: entries.map((sourceEntry) => ({ sourceEntry, messages: sourceEntry.type === "message" ? [sourceEntry.message] : [] })),
        messages: entries.filter((entry) => entry.type === "message").map((entry) => entry.message),
      }),
    },
    modelRegistry: {
      find: (provider: string, id: string) => options.recapModel?.provider === provider && options.recapModel?.id === id ? options.recapModel : undefined,
      getApiKeyAndHeaders: () => assert.fail("authentication belongs to Pi"),
      streamSimple: (...args: any[]) => {
        calls.push(args);
        return { result: () => options.result ? options.result(...args) : Promise.resolve(success()) };
      },
    },
    ui: {
      getEditorText: () => options.draft ?? "",
      setWidget: () => assert.fail("recap has no widget; flock's frames show it"),
      notify: (message: string, level: string) => notices.push({ message, level }),
      onTerminalInput: (handler: (data: string) => void) => { listeners.add(handler); return () => listeners.delete(handler); },
    },
  };
  const directory = mkdtempSync(join(tmpdir(), "recap-test-"));
  if (options.config !== undefined) writeFileSync(join(directory, "recap.local.json"), JSON.stringify(options.config));
  if (options.configText !== undefined) writeFileSync(join(directory, "recap.local.json"), options.configText);
  const emit = (name: string, event = {}) => handlers.get(name)?.(event, ctx);
  t.after(() => {
    emit("session_shutdown");
    rmSync(directory, { recursive: true, force: true });
  });
  const env: Record<string, string | undefined> = {
    PI_CODING_AGENT_DIR: directory, PI_RECAP_AUTO: options.auto, PI_RECAP_DELAY_SECONDS: options.delay,
    PI_SUBAGENT_SESSION: options.childAgent && "test-child", PI_SUBAGENT_AGENT: options.childAgent,
  };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  const setAll = (values: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(values)) value === undefined ? delete process.env[key] : (process.env[key] = value);
  };
  let command: (args: string, ctx: any) => Promise<void>;
  setAll(env);
  try {
    command = registerRecap(pi);
    emit("session_start");
  } finally {
    setAll(saved);
  }
  const input = (data: string) => { for (const listener of listeners) listener(data); };
  const recaps = () => entries.filter((entry) => entry.type === "custom" && entry.customType === "ac-recap");
  return {
    ctx, options, entries, calls, notices, emit, input, listeners, recaps,
    refreshes: () => refreshes,
    command: (args = "") => command(args, ctx),
  };
}

describe("recap generation (/flock recap)", () => {
  it("saves an ac-recap entry, refreshes flock's frames and never registers a widget or command", async (t) => {
    const h = harness(t, { users: 1 });
    await h.command();
    assert.deepEqual(h.recaps().map((entry) => entry.data), [{ text: "Goal complete; review the change.", model: "example-provider/workspace-model" }]);
    assert.equal(h.refreshes(), 1);
    h.options.result = async () => ({ ...success(), content: [{ type: "text", text: "Next task complete." }] });
    h.entries.push({ type: "message", message: { role: "user", content: "More work" } });
    await h.command();
    assert.equal(h.recaps().at(-1).data.text, "Next task complete.");
  });

  it("failed and cancelled requests leave earlier recaps unchanged", async (t) => {
    const h = harness(t);
    await h.command();
    const original = h.entries.at(-1);
    h.options.result = async () => ({ stopReason: "error", content: [], errorMessage: "Provider unavailable" });
    await h.command();
    let finish!: (value: unknown) => void;
    h.options.result = () => new Promise((resolve) => { finish = resolve; });
    const task = h.command();
    h.emit("input");
    h.emit("agent_start");
    finish({ ...success(), content: [{ type: "text", text: "Late recap" }] });
    await task;
    assert.equal(h.recaps().length, 1);
    assert.equal(h.entries.at(-1), original);
    assert.equal(h.refreshes(), 1);
  });

  it("a saved recap survives reopening the session and never enters model context", async (t) => {
    const h = harness(t, { users: 1 });
    await h.command();
    const saved = h.entries.at(-1);
    const directory = mkdtempSync(join(tmpdir(), "recap-session-test-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const session = SessionManager.create(directory, directory);
    for (const entry of h.entries) {
      if (entry.type === "message") session.appendMessage(entry.message);
      else session.appendCustomEntry(entry.customType, entry.data);
    }
    session.appendMessage({ role: "user", content: "A later message", timestamp: Date.now() });
    const reopened = SessionManager.open(session.getSessionFile()!);
    const restored: any = reopened.getBranch().find((entry) => entry.type === "custom");
    assert.equal(restored.customType, "ac-recap");
    assert.deepEqual(restored.data, saved.data);
    assert.deepEqual(reopened.buildSessionContext().messages.map((message) => message.role), ["user", "assistant", "user"]);
  });

  it("keeps the session model and thinking level, with one user message and no tools", async (t) => {
    const h = harness(t);
    await h.command();
    assert.equal(h.calls.length, 1);
    const [model, context, options] = h.calls[0];
    assert.equal(model, h.ctx.model);
    assert.equal(options.reasoning, "high");
    assert.equal(context.tools, undefined);
    assert.equal(context.messages.length, 1);
    assert.ok(options.signal instanceof AbortSignal);
  });

  it("labels the recap with the response model when a virtual model routes the request", async (t) => {
    const h = harness(t, { result: async () => ({ ...success(), provider: "other-provider", model: "physical-model" }) });
    await h.command();
    assert.equal(h.entries.at(-1).data.model, "other-provider/physical-model");
  });

  it("the config selects a recap model without changing the session model", async (t) => {
    const recapModel = { provider: "example-provider", id: "recap/model", reasoning: true };
    const h = harness(t, { config: { model: "example-provider/recap/model", idleDelaySeconds: 120 }, recapModel });
    await h.command("status");
    assert.match(h.notices.at(-1)!.message, /idle delay 120s; model example-provider\/recap\/model/);
    const sessionModel = h.ctx.model;
    await h.command();
    assert.equal(h.calls[0][0], recapModel);
    assert.equal(h.ctx.model, sessionModel);
    assert.equal(h.entries.at(-1).data.model, "example-provider/recap/model");
  });

  it("an unavailable configured model never falls back to another model", async (t) => {
    const h = harness(t, { config: { model: "example-provider/missing" } });
    await h.command();
    assert.equal(h.calls.length, 0);
    assert.match(h.notices.at(-1)!.message, /Recap model not found/);
  });

  it("a non-reasoning model or thinking off gets no reasoning option", async (t) => {
    const plain = harness(t, { config: { model: "example-provider/plain" }, recapModel: { provider: "example-provider", id: "plain", reasoning: false } });
    await plain.command();
    assert.equal(plain.calls[0][2].reasoning, undefined);
    const off = harness(t, { thinking: "off" });
    await off.command();
    assert.equal(off.calls[0][2].reasoning, undefined);
  });

  it("an invalid config blocks requests and says how to recover", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
    const h = harness(t, { configText: "not JSON" });
    t.mock.timers.tick(120_000);
    await h.command();
    assert.equal(h.calls.length, 0);
    assert.equal(h.listeners.size, 0);
    assert.match(h.notices.at(-1)!.message, /Fix the config and \/reload/);
  });

  it("an empty session makes no request", async (t) => {
    const h = harness(t, { users: 0 });
    await h.command();
    assert.equal(h.calls.length, 0);
    assert.match(h.notices.at(-1)!.message, /No conversation/);
  });

  it("settings: on, off, status, delay; anything else shows the /flock recap usage", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
    const h = harness(t);
    h.emit("agent_settled");
    await h.command("off");
    t.mock.timers.tick(180_000);
    await flush();
    assert.equal(h.calls.length, 0, "off cancels the timer");
    await h.command();
    assert.equal(h.calls.length, 1, "a manual recap still works");
    assert.ok(h.notices.some((notice) => notice.message === "Writing recap…"), "/flock recap says it is writing (DX-5 keeps it)");
    await h.command("status");
    assert.equal(h.notices.at(-1)!.message, "Automatic recaps off; idle delay 60s; model session model.");
    for (const args of ["wrong", "delay 60 extra", "delay 0", "delay 1.5", "delay 86401"]) {
      await h.command(args);
      assert.equal(h.notices.at(-1)!.level, "warning", args);
      assert.match(h.notices.at(-1)!.message, /Usage: \/flock recap/, args);
    }
    await h.command("status");
    assert.match(h.notices.at(-1)!.message, /delay 60s/);
  });

  it("asks to wait while the agent runs or the editor has a draft", async (t) => {
    const h = harness(t, { idle: false });
    await h.command();
    assert.equal(h.calls.length, 0);
    assert.match(h.notices.at(-1)!.message, /before \/flock recap/);
  });

  for (const mode of ["rpc", "print", "json"]) {
    it(`${mode} mode has no terminal listener or model requests`, async (t) => {
      const h = harness(t, { mode });
      h.emit("agent_settled");
      await h.command();
      assert.equal(h.listeners.size, 0);
      assert.deepEqual(h.calls, []);
    });
  }
});

describe("idle recaps and cancellation", () => {
  it("a resumed session recaps after 60 seconds idle, once per unchanged conversation", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
    const h = harness(t, { users: 1 });
    t.mock.timers.tick(59_999);
    await flush();
    assert.equal(h.calls.length, 0);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(h.calls.length, 1);
    assert.equal(h.recaps().length, 1);
    // DX-5: an automatic recap is a feed event, not a toast; /flock recap still says it is writing.
    assert.equal(h.notices.some((notice) => notice.message === "Writing recap…"), false);
    assert.deepEqual((({ kind, level, text }) => ({ kind, level, text }))(flockEvents().at(-1)!), { kind: "note", level: "info", text: "Writing recap…" });
    h.input("\x1b[D");
    t.mock.timers.tick(60_000);
    await flush();
    assert.equal(h.calls.length, 1, "an unchanged conversation is not recapped twice");
  });

  it("the config delay applies; the environment overrides it and the command overrides both", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
    const config = harness(t, { config: { model: null, idleDelaySeconds: 120 } });
    t.mock.timers.tick(119_999);
    await flush();
    assert.equal(config.calls.length, 0);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(config.calls.length, 1);
    const env = harness(t, { config: { idleDelaySeconds: 120 }, delay: "90" });
    await env.command("status");
    assert.match(env.notices.at(-1)!.message, /idle delay 90s/);
    await env.command("delay 30");
    t.mock.timers.tick(30_000);
    await flush();
    assert.equal(env.calls.length, 1);
    const bad = harness(t, { config: { idleDelaySeconds: 120 }, delay: "bad" });
    await bad.command("status");
    assert.match(bad.notices.at(-1)!.message, /idle delay 120s/);
  });

  it("the delay command re-arms the timer from the last activity", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
    const h = harness(t);
    h.emit("agent_settled");
    t.mock.timers.tick(500);
    await h.command("delay 1");
    t.mock.timers.tick(499);
    await flush();
    assert.equal(h.calls.length, 0);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(h.calls.length, 1);
  });

  it("changing the delay does not turn automatic recaps back on", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
    const h = harness(t);
    await h.command("off");
    await h.command("delay 2");
    t.mock.timers.tick(60_000);
    await flush();
    assert.equal(h.calls.length, 0);
    await h.command("on");
    t.mock.timers.tick(1999);
    await flush();
    assert.equal(h.calls.length, 0);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(h.calls.length, 1);
  });

  it("new progress allows another idle recap; an aborted run arms none", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
    const h = harness(t);
    t.mock.timers.tick(60_000);
    await flush();
    assert.equal(h.calls.length, 1);
    h.emit("agent_start");
    h.entries.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "New progress" }], stopReason: "stop" } });
    h.emit("agent_settled");
    t.mock.timers.tick(60_000);
    await flush();
    assert.equal(h.calls.length, 2);
    h.emit("agent_start");
    h.entries.push({ type: "message", message: { role: "user", content: "Stop" } });
    h.emit("agent_settled", { aborted: true });
    t.mock.timers.tick(180_000);
    await flush();
    assert.equal(h.calls.length, 2);
  });

  it("typing restarts the idle delay; focus reports and key releases do not", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
    const h = harness(t);
    t.mock.timers.tick(30_000);
    h.input("\x1b[D");
    t.mock.timers.tick(59_000);
    for (const data of ["\x1b[I", "\x1b[O", "\x1b[?1004;1$y", "\x1b[13;1:3u"]) h.input(data);
    t.mock.timers.tick(999);
    await flush();
    assert.equal(h.calls.length, 0);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(h.calls.length, 1);
  });

  it("a run pauses the idle timer until it settles", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
    const h = harness(t);
    h.emit("agent_start");
    h.input("\x1b[D");
    t.mock.timers.tick(120_000);
    await flush();
    assert.equal(h.calls.length, 0);
    h.emit("agent_settled");
    t.mock.timers.tick(59_999);
    await flush();
    assert.equal(h.calls.length, 0);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(h.calls.length, 1);
  });

  it("clearing a draft restarts the idle timer", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
    const h = harness(t, { draft: "Unsent text" });
    t.mock.timers.tick(60_000);
    await flush();
    assert.equal(h.calls.length, 0);
    h.input("\x7f");
    h.options.draft = "";
    t.mock.timers.tick(60_000);
    await flush();
    assert.equal(h.calls.length, 1);
  });

  for (const options of [{ users: 0 }, { draft: "Unsent text" }, { pending: true }, { idle: false }]) {
    it(`no automatic recap for ${JSON.stringify(options)}`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
      const h = harness(t, options);
      h.emit("agent_settled");
      t.mock.timers.tick(60_000);
      await flush();
      assert.equal(h.calls.length, 0);
    });
  }

  it("a blocking UI prompt defers the recap until it closes", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
    const h = harness(t);
    h.emit("agent_settled");
    h.emit("ui_prompt_start");
    t.mock.timers.tick(60_000);
    await flush();
    assert.equal(h.calls.length, 0);
    h.emit("ui_prompt_end");
    t.mock.timers.tick(59_999);
    await flush();
    assert.equal(h.calls.length, 0);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(h.calls.length, 1);
  });

  for (const event of ["input", "user_bash", "agent_start", "model_select", "thinking_level_select", "session_before_tree", "session_before_compact", "session_shutdown"]) {
    it(`${event} cancels a pending request and drops its late result`, async (t) => {
      let finish!: (value: unknown) => void;
      const h = harness(t, { result: () => new Promise((resolve) => { finish = resolve; }) });
      let settled = false;
      const task = h.command().then(() => { settled = true; });
      h.emit(event);
      assert.equal(h.calls[0][2].signal.aborted, true);
      await flush();
      assert.equal(settled, true, "cancelling does not wait for the provider");
      finish(success());
      await task;
      assert.equal(h.recaps().length, 0);
    });
  }

  it("releasing Enter after the command does not cancel it; typing does, and a second command makes no second call", async (t) => {
    let finish!: (value: unknown) => void;
    const h = harness(t, { result: () => new Promise((resolve) => { finish = resolve; }) });
    let task = h.command();
    h.input("\x1b[13;1:3u");
    assert.equal(h.calls[0][2].signal.aborted, false);
    finish(success());
    await task;
    assert.equal(h.recaps().length, 1);
    h.entries.push({ type: "message", message: { role: "user", content: "More" } });
    task = h.command();
    await h.command();
    assert.equal(h.calls.length, 2);
    h.input("x");
    finish(success());
    await task;
    assert.equal(h.calls[1][2].signal.aborted, true);
    assert.equal(h.recaps().length, 1);
  });

  it("a stalled provider cannot hold the command past its 30s deadline", async (t) => {
    const deadlines: AbortController[] = [];
    t.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
      assert.equal(milliseconds, 30_000);
      const deadline = new AbortController();
      deadlines.push(deadline);
      return deadline.signal;
    });
    let finish!: (value: unknown) => void;
    const h = harness(t, { result: () => new Promise((resolve) => { finish = resolve; }) });
    let settled = false;
    const task = h.command().then(() => { settled = true; });
    await flush();
    assert.equal(settled, false);
    deadlines[0].abort(new DOMException("Deadline reached", "TimeoutError"));
    await flush();
    assert.equal(settled, true);
    await task;
    assert.match(h.notices.at(-1)!.message, /request timed out/);
    finish(success());
    await flush();
    assert.equal(h.recaps().length, 0, "a late result does not appear after the deadline");
    h.options.result = async () => success();
    await h.command();
    assert.equal(h.calls.length, 2, "a timed-out request does not block a retry");
    assert.equal(h.recaps().length, 1);
  });

  it("changed content discards a result even without a lifecycle event", async (t) => {
    let finish!: (value: unknown) => void;
    const h = harness(t, { result: () => new Promise((resolve) => { finish = resolve; }) });
    const task = h.command();
    h.entries[0].message.content = "Edited goal";
    finish(success());
    await task;
    assert.equal(h.recaps().length, 0);
  });

  it("provider errors and truncated replies give a notice, not a partial recap", async (t) => {
    const h = harness(t, { result: async () => ({ stopReason: "error", errorMessage: "Unsupported effort", content: [] }) });
    await h.command();
    assert.match(h.notices.at(-1)!.message, /Unsupported effort/);
    h.options.result = async () => ({ stopReason: "length", content: [{ type: "text", text: "Incomplete" }] });
    await h.command();
    assert.match(h.notices.at(-1)!.message, /did not finish\. Try \/flock recap again/);
    assert.equal(h.recaps().length, 0);
  });

  for (const [who, childAgent, auto, expected] of [["the lead", undefined, undefined, 1], ["a repo child", "repo", undefined, 1], ["a repo child with PI_RECAP_AUTO=off", "repo", "off", 0], ["a helper child", "helper", undefined, 0], ["a helper child with PI_RECAP_AUTO=on", "helper", "on", 1]] as const) {
    it(`idle recaps for ${who}: ${expected ? "on" : "off"}`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
      const h = harness(t, { childAgent, auto });
      h.emit("agent_start");
      h.emit("agent_settled");
      t.mock.timers.tick(60_000);
      await flush();
      assert.equal(h.calls.length, expected);
    });
  }
});
