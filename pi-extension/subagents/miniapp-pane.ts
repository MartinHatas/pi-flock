import { execFile } from "node:child_process";
import type { PaneArtifact } from "../../miniapp/shared/snapshot.ts";
import { redactThenCut, relayBytes, stripTerminal } from "../telegram/snapshot-redact.ts";

/**
 * MA-11: Peek: a child's pane, its last PANE_LINES lines, captured when the app asks (never polled), plain, redacted
 * with the door's secrets (the relay secret, the bot token) and every credential pattern, then cut to PANE_BUDGET_BYTES
 * as sent (its oldest lines go first). A pane can show what a tool printed (secrets, file contents): redaction is the
 * defence, and `flock.telegram.miniApp.peek: false` turns it off.
 */
export const PANE_LINES = 60;
export const PANE_BUDGET_BYTES = 32 * 1024;

/** tmux's own capture: printed (`-p`), wrapped lines joined (`-J`), from PANE_LINES lines back (`-S -60`). */
export const paneArgs = (surface: string) => ["capture-pane", "-p", "-J", "-S", `-${PANE_LINES}`, "-t", surface];

/** The pane's text through tmux (execFile, no shell); rejects with tmux's own words. */
export const capturePane = (args: string[]) => new Promise<string>((resolve, reject) => {
  execFile("tmux", args, { encoding: "utf8", timeout: 3_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => (error ? reject(new Error(String(stderr || error.message).trim())) : resolve(stdout)));
});

/** The artifact: plain lines (trailing blanks dropped), redacted as a whole (a key over several lines too), then fitted. */
export function paneArtifact(child: string, text: string, at: number, secrets: readonly (string | undefined)[]): PaneArtifact {
  // rv-56: whole terminal sequences go (an OSC title or clipboard payload, a DCS or APC string), then the controls.
  const plain = stripTerminal(text.replace(/\r\n?/g, "\n"));
  const lines = redactThenCut(plain, secrets).split("\n");
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  let artifact: PaneArtifact = { kind: "pane", child, at, lines };
  while (artifact.lines.length > 1 && relayBytes(artifact, secrets) > PANE_BUDGET_BYTES) artifact = { ...artifact, lines: artifact.lines.slice(Math.max(1, Math.ceil(artifact.lines.length / 10))), truncated: true };
  // One line alone over the budget: cut it (redacted already, so no secret is left half).
  if (relayBytes(artifact, secrets) > PANE_BUDGET_BYTES) artifact = { ...artifact, lines: [redactThenCut(artifact.lines[0] ?? "", secrets, PANE_BUDGET_BYTES / 4)], truncated: true };
  return artifact;
}

export type PeekInput = {
  /** `flock.telegram.miniApp.peek`. */
  peek: boolean; flockOn: boolean; publishing: boolean; child: string;
  /** The running child (not a gate reviewer), with its pane; undefined: not running. */
  running?: { surface: string };
  secrets: readonly (string | undefined)[];
};
/** A pane artifact, or why not: Peek off, flock off, publishing off, the child not running or without a pane, tmux failing. */
export async function panePeek(input: PeekInput, capture: (args: string[]) => Promise<string> = capturePane, now: () => number = Date.now): Promise<{ artifact: PaneArtifact } | { error: string }> {
  if (!input.peek) return { error: "Peek is off on this Pi (flock.telegram.miniApp.peek)" };
  if (!input.flockOn) return { error: "flock is off in this session" };
  if (!input.publishing) return { error: "publishing is off: turn it on in the TUI with /fl telegram on" };
  if (!input.running) return { error: `${input.child} isn't running: nothing to peek at` };
  if (!input.running.surface) return { error: `${input.child} has no pane` };
  let text: string;
  try {
    text = await capture(paneArgs(input.running.surface));
  } catch (error) {
    return { error: `the pane can't be read: ${(error as Error).message}` };
  }
  return { artifact: paneArtifact(input.child, text, now(), input.secrets) };
}
