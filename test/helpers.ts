// Shared test harness: temp dirs, env, a fake pi, a fake tmux and the child extension.
// Imported first by every test file, so hermetic-env runs before any extension module.
import "./hermetic-env.ts";
import { afterEach } from "node:test";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { execFileSync, type ChildProcess } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { queuedFiles } from "../pi-extension/subagents/reports.ts";
import { setEmoji } from "../pi-extension/subagents/flair.ts";
import { statusConfig } from "../pi-extension/subagents/state.ts";
import { pacing } from "../pi-extension/telegram/pace.ts";

// QO-1: every test written before Quack Ops pins today's plain text, so the suite runs with emoji off (the default for
// users stays on): each of those tests is an off snapshot. test/flair.test.ts turns them on and checks the flair.
setEmoji(false);
statusConfig.flockDefaults.emoji = "off";
// TG-9: suites not about the chat-wide pacer run with no gap (reservations still go through pace.json);
// test/telegram-pace.test.ts puts the real 3 s gap back.
pacing.gapMs = 0;

/** The lead extension's internals (index.ts `__test__`). */
export const testApi = (subagentsModule as any).__test__;

export function createTestDir(prefix = "subagents-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Envelopes still queued in a child's inbox dir, oldest first. */
export function queuedInbox(sessionFile: string): any[] {
  return queuedFiles(`${sessionFile}.inbox.d`).map((file) => JSON.parse(readFileSync(file, "utf8")));
}

export function createSessionFile(dir: string, entries: object[]): string {
  const file = join(dir, "test-session.jsonl");
  const content = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
  writeFileSync(file, content);
  return file;
}

export function withTempDir(run: (dir: string) => void) {
  const dir = createTestDir();
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function restoreEnvVar(name: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
}

/** Sets (or, for `undefined`, deletes) env vars; the returned function restores the previous values. */
export function setEnv(vars: Record<string, string | undefined>): () => void {
  const saved = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(vars)) restoreEnvVar(key, value);
  return () => {
    for (const [key, value] of Object.entries(saved)) restoreEnvVar(key, value);
  };
}

export function withMockedNow<T>(now: number, fn: () => T): T {
  const originalNow = Date.now;
  Date.now = () => now;
  try {
    return fn();
  } finally {
    Date.now = originalNow;
  }
}

/** Lets pending promise chains run: ten turns of the event loop. */
export const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve)); };

/** Polls `check` every 10 ms until it holds; fails naming `what` after `timeoutMs`. For state a timer or I/O sets. */
export async function until(check: () => boolean, what: string, timeoutMs = 10_000) {
  for (const end = Date.now() + timeoutMs; !check(); await new Promise((resolve) => setTimeout(resolve, 10))) {
    if (Date.now() > end) throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
  }
}

export function writeAgentFile(
  agentsDir: string,
  name: string,
  frontmatter: string,
  body = "You are a test agent.",
) {
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(join(agentsDir, `${name}.md`), `---\n${frontmatter}\n---\n\n${body}\n`);
}

export async function withIsolatedAgentEnv(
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

/**
 * The lead's session as far as Pi 1.8 hands extension messages to it
 * (agent-session.js sendCustomMessage, _startRun, clearQueue, _emitAgentSettled).
 * Idle: a display-only message is in the session at once. A turn-starting one
 * starts a run, which first takes any steer still queued (Pi keeps the queue
 * across runs; only Esc clears it), then the message. The run ends at once
 * (no agent_settled) unless `holdRuns()`: then it stays busy until `settle()`.
 * `failRuns(n)`: the next n runs fail to start (the message is lost and no
 * agent_settled comes), as a run-start error does.
 * Busy (`start()`): a steer waits in the agent queue until `turn()`, a turn
 * boundary, takes it in; a no-turn message waits until the run ends.
 * `escape()` is Esc in the lead: the queue is cleared, and the run is still
 * ending (busy) until `settle(true)`; a steer sent in between stays queued for
 * the next run. `abort()` is both at once. `settle()` fires agent_settled; a
 * turn-starting message sent while its handlers run is sent after them, as Pi
 * defers it. `settleAsync()` is a settle whose handlers include a slow async one:
 * until the returned function runs, the lead looks idle, but a turn-starting
 * message sent meanwhile is still held.
 */
function fakeLeadSession(fire: (event: string, payload: any, ctx: any) => unknown) {
  const entries: any[] = [];
  const steers: any[] = [];
  const noTurn: any[] = [];
  const deferred: Array<[any, any]> = [];
  let busy = false;
  let settling = false;
  let hold = false;
  let failing = 0;
  const append = (message: any) => entries.push({ type: "custom_message", customType: message.customType, content: message.content, display: message.display, details: message.details });
  const run = (message: any) => {
    if (failing > 0) {
      failing--;
      return;
    }
    steers.splice(0).forEach(append);
    append(message);
    busy = hold;
  };
  const send = (message: any, options: any = {}) => {
    if (busy && options.triggerTurn !== false) steers.push(message);
    else if (busy) noTurn.push(message);
    else if (settling && options.triggerTurn) deferred.push([message, options]);
    else if (options.triggerTurn) run(message);
    else append(message);
  };
  const ctx = {
    hasUI: false,
    cwd: process.cwd(),
    ui: { notify() {}, setWidget() {}, setStatus() {} },
    isIdle: () => !busy,
    hasPendingMessages: () => steers.length > 0,
    sessionManager: { getEntries: () => [...entries], getBranch: () => [...entries], getSessionId: () => undefined, getSessionDir: () => undefined },
  };
  /** agent_settled; the returned function ends it (another extension's async handler still running until then). */
  const settleAsync = (aborted = false) => {
    busy = false;
    noTurn.splice(0).forEach(append);
    settling = true;
    fire("agent_settled", { type: "agent_settled", aborted }, ctx);
    return () => {
      settling = false;
      for (const [message, options] of deferred.splice(0)) send(message, options);
    };
  };
  const settle = (aborted = false) => settleAsync(aborted)();
  return {
    entries,
    steers,
    ctx,
    send,
    start() { busy = true; },
    turn() { steers.splice(0).forEach(append); },
    escape() { steers.length = 0; },
    settleAsync,
    abort() { steers.length = 0; settle(true); },
    holdRuns() { hold = true; },
    failRuns(n: number) { failing = n; },
    settle,
  };
}

/**
 * One agent run as Pi 1.8 emits it (agent-session.js _startRun, _handlePostAgentRun):
 * each attempt is agent_start … agent_end, and a retryable error or queued
 * message makes Pi continue with another attempt after agent_end. agent_settled
 * comes once, after the last. `afterAttempt(i)` runs after attempt i's agent_end.
 */
export function piRun(fire: (event: string, payload?: any) => unknown, attempts: any[][], opts: { aborted?: boolean; afterAttempt?: (i: number) => void } = {}) {
  attempts.forEach((messages, i) => {
    fire("agent_start");
    fire("agent_end", { messages });
    opts.afterAttempt?.(i);
  });
  fire("agent_settled", { aborted: !!opts.aborted });
}

/**
 * A fake pi ExtensionAPI that records what an extension registers and sends.
 * `handlers` keeps every `on()` handler per event; `fire` runs them all, as pi does.
 * `lead` is the session sent messages land in (fakeLeadSession); `startSession()`
 * fires session_start with its context.
 */
export function createMockExtensionApi() {
  const handlers = new Map<string, Function[]>();
  const registeredTools: Array<any> = [];
  const registeredCommands: Array<any> = [];
  const registeredShortcuts = new Map<string, any>();
  const registeredMessageRenderers: Array<any> = [];
  const markdownTransformers: Array<{ transformer: (markdown: string) => string; options?: { messageTypes?: string[] } }> = [];
  const sentUserMessages: string[] = [];
  const sentMessages: Array<any> = [];
  // pi's shared event bus between extensions.
  const listeners = new Map<string, Function[]>();
  const events = {
    on(channel: string, handler: Function) {
      listeners.set(channel, [...(listeners.get(channel) ?? []), handler]);
    },
    emit(channel: string, data: unknown) {
      for (const handler of listeners.get(channel) ?? []) handler(data);
    },
  };
  const fire = (event: string, payload: any = {}, ctx: any = {}) => (handlers.get(event) ?? []).map((fn) => fn(payload, ctx));
  const lead = fakeLeadSession(fire);
  return {
    handlers,
    fire,
    lead,
    startSession: () => fire("session_start", { type: "session_start", reason: "startup" }, lead.ctx),
    registeredTools,
    registeredCommands,
    registeredShortcuts,
    registeredMessageRenderers,
    markdownTransformers,
    sentUserMessages,
    sentMessages,
    api: {
      events,
      on(event: string, handler: Function) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      },
      registerTool(tool: any) {
        registeredTools.push(tool);
      },
      registerCommand(name: string, command: any) {
        registeredCommands.push({ name, ...command });
      },
      registerMessageRenderer(name: string, renderer: any) {
        registeredMessageRenderers.push({ name, renderer });
      },
      registerMarkdownTransformer(transformer: any, options?: any) {
        markdownTransformers.push({ transformer, options });
      },
      registerShortcut(key: string, shortcut: any) {
        registeredShortcuts.set(key, shortcut);
      },
      sendUserMessage(message: string) {
        sentUserMessages.push(message);
      },
      sendMessage(message: any, options?: any) {
        sentMessages.push({ message, options });
        lead.send(message, options);
      },
      getAllTools() {
        return [];
      },
      getActiveTools() {
        return [];
      },
      setActiveTools() {},
      appendEntry() {},
    } as any,
  };
}

// Child extensions loaded by any test; each is shut down after its test so no card timer outlives it.
const openChildren = new Set<() => void>();
afterEach(() => {
  for (const shutdown of [...openChildren]) shutdown();
});

/**
 * Loads the child extension (subagent-done.ts) into a fake pi, with whatever PI_SUBAGENT_* env the caller set.
 * `shutdown(fire)` registers how to fire session_shutdown; it runs after the test unless the test fired it.
 */
export async function loadChildExtension(configure: (api: any) => void = () => {}) {
  const pi = createMockExtensionApi();
  configure(pi.api);
  const mod = await import("../pi-extension/subagents/subagent-done.ts");
  mod.default(pi.api);
  let shutdown = () => {};
  let closed = false;
  // session_shutdown fired by the test or by the harness counts once.
  pi.api.on("session_shutdown", () => {
    closed = true;
    openChildren.delete(shutdown);
  });
  return {
    ...pi,
    tools: new Map<string, any>(pi.registeredTools.map((tool) => [tool.name, tool])),
    commands: new Map<string, any>(pi.registeredCommands.map((command) => [command.name, command])),
    shortcuts: pi.registeredShortcuts,
    /** `fireShutdown` fires session_shutdown the way this harness fires events. */
    closeAfterTest(fireShutdown: () => void) {
      shutdown = () => {
        openChildren.delete(shutdown);
        if (!closed) fireShutdown();
      };
      openChildren.add(shutdown);
    },
  };
}

/**
 * Async child processes (`execFile` tmux calls) still running, each with a promise that settles on its `close`,
 * which is when execFile calls back. Process exit (`ProcessWrap` gone) comes earlier, before stdio drains.
 */
const running = new Map<ChildProcess, Promise<void>>();
subscribe("child_process", ({ process: child }: any) => {
  running.set(child, new Promise((resolve) => child.once("close", () => { running.delete(child); resolve(); })));
});

/**
 * Waits until every async child process this test process spawned has closed and called back. A callback that
 * spawns another (a queued tmux write) is waited for too: it runs before the awaited close resolves.
 */
export async function tmuxIdle(timeoutMs = 10_000) {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => { timer = setTimeout(reject, timeoutMs, new Error("tmux calls still running")); });
  try {
    while (running.size) await Promise.race([...running.values(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

const WARMUP = "FAKE_TMUX_WARMUP";

/**
 * A fake `tmux` first on PATH. By default it logs each call's arguments, one line per call, to `log`;
 * `script` replaces that body (shell, `$1` is the subcommand; `LOG_ARGS` is the logging line).
 * `pane`: TMUX_PANE to set, `null` to unset. `tmux`: TMUX to set.
 * `restore()` puts PATH, TMUX_PANE and TMUX back and deletes the dir.
 *
 * macOS checks a new executable on its first exec, which can take seconds on a loaded machine and
 * outlast the extension's 2s tmux timeouts. The script is run once here, so that cost is paid up front;
 * `write()` rewrites it in place, which keeps it checked.
 */
export function fakeTmux(opts: { script?: (LOG_ARGS: string) => string; pane?: string | null; tmux?: string } = {}) {
  const dir = createTestDir("fake-tmux-");
  const bin = join(dir, "tmux");
  const log = join(dir, "tmux.log");
  const LOG_ARGS = `echo "$*" >> '${log}'`;
  const write = (script = opts.script) => writeFileSync(bin, `#!/bin/sh\n[ -n "$${WARMUP}" ] && exit 0\n${script ? script(LOG_ARGS) : LOG_ARGS}\n`, { mode: 0o755 });
  write();
  execFileSync(bin, [], { env: { ...process.env, [WARMUP]: "1" }, stdio: "ignore" });
  const restoreEnv = setEnv({
    PATH: `${dir}:${process.env.PATH}`,
    ...(opts.pane !== undefined ? { TMUX_PANE: opts.pane ?? undefined } : {}),
    ...(opts.tmux !== undefined ? { TMUX: opts.tmux } : {}),
  });
  const text = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
  return {
    dir,
    log,
    /** Replace the script, in place, as with `opts.script`. */
    write,
    text,
    calls: () => text().split("\n").filter(Boolean),
    restore() {
      restoreEnv();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * DX-7/9: a fake `ctx.ui.custom` for the dashboard overlay: `keys[i]` is typed into the i-th opening, its last render
 * (ANSI stripped, `width` wide) goes to `screens`, then Esc up to three times: out of a tab or the details, then closed.
 */
export function dashboardUi(keys: string[][], screens: string[][] = [], width = 140, calls?: string[]) {
  return (factory: Function) => new Promise((resolve) => {
    calls?.push("dashboard");
    // Closed (a pick), pi drops the overlay: no more keys reach it.
    let closed = false;
    const view = factory({ terminal: { rows: 40 }, requestRender() {} }, {}, {}, (pick: unknown) => { closed = true; resolve(pick); });
    for (const key of keys.shift() ?? []) if (!closed) view.handleInput(key);
    screens.push(view.render(width).map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")));
    for (let i = 0; i < 3 && !closed; i++) view.handleInput("\x1b");
  });
}

/** The fields every fake FlockHost needs for the dashboard: empty data and settled dialogs. */
export const dashboardHost = (data: any = {}) => ({
  dashboard: () => ({ title: "", flockOn: true, autoSpawn: false, children: [], ...data }),
  reviewDialogs: async () => {},
});
