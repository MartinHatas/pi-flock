/**
 * CH-1: in a child pane, a shell call (`bash`, `safe_bash`) without a timeout gets `flock.defaults.childBashTimeoutSec`,
 * so an unattended child can't hang forever in one (an endless loop once held a child 18 h). An explicit timeout is kept.
 * Pi validates a clone of the model's arguments, so the change reaches the tool only, not the transcript. When a
 * defaulted call times out, the lead gets one Feed event (no model message); the child sees Pi's normal timeout error.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { queueReport } from "./reports.ts";
import { statusConfig } from "./state.ts";

/** Shell tools whose `timeout` is in seconds: Pi's bash, and flock's safe_bash, which hands its params to it. */
const SHELL_TOOLS = new Set(["bash", "safe_bash"]);

export function registerChildShellTimeout(pi: ExtensionAPI): void {
  /** Calls this child gave the default, by tool call id, with that timeout. */
  const defaulted = new Map<string, number>();

  pi.on("tool_call", (event) => {
    const seconds = statusConfig.childBashTimeoutSec;
    if (!process.env.PI_SUBAGENT_SESSION || !seconds || !SHELL_TOOLS.has(event.toolName)) return;
    const input = event.input as { timeout?: number };
    if (input.timeout != null) return;
    input.timeout = seconds;
    defaulted.set(event.toolCallId, seconds);
  });

  pi.on("tool_result", (event) => {
    const seconds = defaulted.get(event.toolCallId);
    defaulted.delete(event.toolCallId);
    const sessionFile = process.env.PI_SUBAGENT_SESSION;
    if (!seconds || !sessionFile || !event.isError) return;
    const text = event.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    // Pi's bash ends a timed-out call's error text with this line.
    if (!text.includes(`Command timed out after ${seconds} seconds`)) return;
    try {
      queueReport(sessionFile, { v: 2, state: "shell-timeout", seconds, report: `shell command timed out after ${seconds} seconds` });
    } catch {} // Feed note only: the tool result must not fail on it.
  });

  // A blocked or aborted call gets no tool_result.
  pi.on("tool_execution_end", (event) => {
    defaulted.delete(event.toolCallId);
  });
}
