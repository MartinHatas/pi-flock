// CH-1: a child's shell command without a timeout gets flock.defaults.childBashTimeoutSec (7200 s by default), so an
// unattended child can't hang forever in one; a timeout it hits is one Feed event in the lead. The lead is untouched.
import { createMockExtensionApi, loadChildExtension, setEnv } from "./helpers.ts";
import { child, fixture, lead } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { join } from "node:path";
import { deliverPendingReport } from "../pi-extension/subagents/orders.ts";
import { flockEvents, loadEvents } from "../pi-extension/subagents/events.ts";
import { eventLine } from "../pi-extension/subagents/feed.ts";
import { setEmoji } from "../pi-extension/subagents/flair.ts";
import { statusConfig } from "../pi-extension/subagents/state.ts";
import { parseStatusConfig } from "../pi-extension/subagents/status.ts";

const configured = statusConfig.childBashTimeoutSec;
afterEach(() => { statusConfig.childBashTimeoutSec = configured; });
beforeEach(() => loadEvents([]));

/** The child extension; its handlers run with PI_SUBAGENT_SESSION set, as in a child pane. */
async function bootChild(sessionFile = join(fixture.root, "api.jsonl")) {
  const restore = setEnv({ PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_NAME: "api" });
  const { handlers, closeAfterTest } = await loadChildExtension();
  restore();
  const fire = (event: string, payload: any) => {
    const back = setEnv({ PI_SUBAGENT_SESSION: sessionFile });
    try {
      for (const fn of handlers.get(event) ?? []) fn(payload, {});
    } finally {
      back();
    }
  };
  closeAfterTest(() => fire("session_shutdown", {}));
  /** The input a tool call runs with, after the handlers. */
  const call = (toolName: string, input: Record<string, unknown>, toolCallId = "t1") => {
    fire("tool_call", { type: "tool_call", toolName, toolCallId, input });
    return input;
  };
  return { fire, call };
}

describe("child shell timeout (CH-1)", () => {
  it("defaults to 7200 s in config", () => {
    assert.equal(parseStatusConfig({ status: { enabled: true } }).childBashTimeoutSec, 7200);
    assert.equal(configured, 7200, "config.json.example");
  });

  it("a child's bash or safe_bash call without a timeout gets 7200; an explicit timeout is kept, even a larger one", async () => {
    const { call } = await bootChild();
    assert.deepEqual(call("bash", { command: "sleep 1" }), { command: "sleep 1", timeout: 7200 });
    assert.deepEqual(call("safe_bash", { command: "ls" }), { command: "ls", timeout: 7200 });
    assert.deepEqual(call("bash", { command: "make", timeout: 30 }), { command: "make", timeout: 30 });
    assert.deepEqual(call("bash", { command: "soak", timeout: 86_400 }), { command: "soak", timeout: 86_400 });
    assert.deepEqual(call("read", { path: "x" }), { path: "x" }, "other tools are untouched");
  });

  it("flock.defaults.childBashTimeoutSec sets it; 0 turns it off", async () => {
    const { call } = await bootChild();
    statusConfig.childBashTimeoutSec = 600;
    assert.deepEqual(call("bash", { command: "a" }), { command: "a", timeout: 600 });
    statusConfig.childBashTimeoutSec = 0;
    assert.deepEqual(call("bash", { command: "b" }), { command: "b" });
  });

  it("config: a positive integer or 0; anything else is rejected with a clear message", () => {
    const parse = (childBashTimeoutSec: unknown) => parseStatusConfig({ status: { enabled: true }, flock: { defaults: { childBashTimeoutSec } } });
    assert.equal(parse(60).childBashTimeoutSec, 60);
    assert.equal(parse(0).childBashTimeoutSec, 0);
    assert.equal(parse(2_147_483).childBashTimeoutSec, 2_147_483);
    for (const bad of [-1, 1.5, "7200", null, true, 2_147_484]) {
      assert.throws(() => parse(bad), /flock\.defaults\.childBashTimeoutSec must be a positive integer \(seconds, at most 2147483\) or 0 \(off\)/, String(bad));
    }
  });

  it("the lead session is untouched: its bash calls keep no timeout", async () => {
    const pi = lead();
    const input = { command: "sleep 1" };
    for (const fn of pi.handlers.get("tool_call") ?? []) await fn({ type: "tool_call", toolName: "bash", toolCallId: "l1", input }, {});
    assert.deepEqual(input, { command: "sleep 1" });
    // The child extension without PI_SUBAGENT_SESSION does nothing either.
    const bare = createMockExtensionApi();
    (await import("../pi-extension/subagents/child-shell-timeout.ts")).registerChildShellTimeout(bare.api);
    const restore = setEnv({ PI_SUBAGENT_SESSION: undefined });
    try {
      for (const fn of bare.handlers.get("tool_call") ?? []) fn({ type: "tool_call", toolName: "bash", toolCallId: "l2", input }, {});
    } finally {
      restore();
    }
    assert.deepEqual(input, { command: "sleep 1" });
  });

  it("a defaulted call that times out is one Feed event in the lead: `⌛ api shell command timed out after 2h` (plain text stored)", async () => {
    const pi = lead();
    const api = child("api", fixture.root);
    const { fire, call } = await bootChild(api.sessionFile);
    const timedOut = (toolCallId: string, seconds: number) => fire("tool_result", { type: "tool_result", toolName: "bash", toolCallId, input: {}, isError: true, content: [{ type: "text", text: `partial output\n\nCommand timed out after ${seconds} seconds` }] });
    call("bash", { command: "python3 loop.py" }, "t1");
    timedOut("t1", 7200);
    // A timeout the model chose, and a defaulted call that failed otherwise, are no event.
    call("bash", { command: "make", timeout: 30 }, "t2");
    timedOut("t2", 30);
    call("bash", { command: "false" }, "t3");
    fire("tool_result", { type: "tool_result", toolName: "bash", toolCallId: "t3", input: {}, isError: true, content: [{ type: "text", text: "Command exited with code 1" }] });
    // A configured value shows as itself.
    statusConfig.childBashTimeoutSec = 90;
    call("safe_bash", { command: "sleep 100" }, "t4");
    timedOut("t4", 90);
    deliverPendingReport(api);
    assert.deepEqual(flockEvents().map(({ kind, level, child, text }) => ({ kind, level, child, text })), [
      { kind: "note", level: "warn", child: "api", text: "api shell command timed out after 2h" },
      { kind: "note", level: "warn", child: "api", text: "api shell command timed out after 90s" },
    ]);
    assert.equal(pi.sentMessages.length, 0, "Feed only: nothing sent to the lead's model");
    // QO-1: the Feed draws the glyph while emoji are on (and the line fits); the stored text never has it.
    const strip = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "").replace(/^\S+ /, "");
    const source = { seen: () => Infinity, now: () => Date.now() };
    const [event] = flockEvents();
    assert.equal(strip(eventLine(source, event)), "api shell command timed out after 2h");
    setEmoji(true);
    try {
      assert.equal(strip(eventLine(source, event)), "⌛ api shell command timed out after 2h");
      assert.equal(strip(eventLine(source, event, 20)), "api shell command timed out after 2h", "drops first when short of room");
    } finally {
      setEmoji(false);
    }
  });
});
