// A2-27: importing the extension, or starting its refresh timers without stopping them, must not keep a plain node process alive.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const extensionDir = fileURLToPath(new URL("../pi-extension/subagents/", import.meta.url));
const modules = readdirSync(extensionDir, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts")).sort();
const url = (file: string) => pathToFileURL(join(extensionDir, file)).href;
const EXIT_WITHIN_MS = 10_000;

/** Runs `script` as an ES module in a fresh node with no Pi or tmux env; resolves with its exit code, or "hung". */
function runScript(script: string, env: Record<string, string> = {}): Promise<{ code: number | "hung"; stdout: string; stderr: string }> {
  const dir = mkdtempSync(join(tmpdir(), "subagents-exit-"));
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PI_") && key !== "TMUX" && key !== "TMUX_PANE"));
  return new Promise((resolve) => {
    execFile(process.execPath, ["--input-type=module", "-e", script], {
      cwd: dir, timeout: EXIT_WITHIN_MS, killSignal: "SIGKILL",
      env: { ...clean, PI_CODING_AGENT_DIR: join(dir, "agent"), ...env },
    }, (error, stdout, stderr) => {
      rmSync(dir, { recursive: true, force: true });
      resolve({ code: error?.killed ? "hung" : typeof error?.code === "number" ? error.code : 0, stdout, stderr });
    });
  });
}

describe("module side effects (A2-27)", () => {
  it("every extension module imports in a plain node process that then exits", async () => {
    assert.ok(modules.includes("panel.ts") && modules.includes("index.ts"));
    const script = `for (const m of ${JSON.stringify(modules.map(url))}) await import(m); console.log("imported");`;
    const run = await runScript(script);
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.stdout.trim(), "imported");
  });

  it("a process that starts the panel, status and child inbox timers and never stops them still exits", async () => {
    const script = `
      const { live, runningSubagents, WIDGET_INTERVAL_KEY, STATUS_INTERVAL_KEY } = await import(${JSON.stringify(url("state.ts"))});
      const { startWidgetRefresh } = await import(${JSON.stringify(url("panel.ts"))});
      const { startStatusRefresh } = await import(${JSON.stringify(url("watch.ts"))});
      const { createStatusState } = await import(${JSON.stringify(url("status.ts"))});
      const child = await import(${JSON.stringify(url("subagent-done.ts"))});
      const noop = () => [];
      const handlers = new Map();
      // Any Pi API call the extension makes is a no-op returning [], except on() which keeps the handler.
      const pi = new Proxy({}, { get: (_, key) => key === "on" ? (event, fn) => handlers.set(event, [...(handlers.get(event) ?? []), fn]) : key === "events" ? { on() {}, emit() {} } : noop });
      const ui = new Proxy({}, { get: () => noop });
      runningSubagents.set("api", { id: "api", name: "api", task: "t", surface: "%9", startTime: Date.now(), sessionFile: process.env.PI_SUBAGENT_SESSION + ".lead", statusState: createStatusState({ startTimeMs: Date.now() }) });
      live.ctx = { hasUI: true, ui, isIdle: () => true, sessionManager: { getEntries: noop } };
      startWidgetRefresh();
      startStatusRefresh(pi);
      child.default(pi);
      for (const fn of handlers.get("session_start") ?? []) await fn({ type: "session_start", reason: "startup" }, { hasUI: true, ui, cwd: process.cwd(), sessionManager: { getBranch: noop, getEntries: noop } });
      console.log(globalThis[WIDGET_INTERVAL_KEY] && globalThis[STATUS_INTERVAL_KEY] ? "timers running" : "no timers");
    `;
    const run = await runScript(script, { PI_SUBAGENT_SESSION: join(tmpdir(), `subagents-exit-${process.pid}.jsonl`) });
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.stdout.trim().split("\n").at(-1), "timers running", "the timers started, so the exit proves they don't hold the process");
  });
});
