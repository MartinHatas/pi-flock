import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

/**
 * DX-11: the dashboard's `y`. Text goes to the terminal's clipboard with OSC 52 (through tmux when inside it), and also
 * to the system clipboard command when one is on PATH (pbcopy, wl-copy, xclip): OSC 52 is off in some terminals, and
 * a command can't reach the clipboard of the machine an ssh session came from.
 */

/** Bytes copied at most. */
export const CLIPBOARD_CAP = 100_000;

/** OSC 52 setting the clipboard to `text`; inside tmux wrapped in its passthrough (ESCs doubled), so tmux hands it on. */
export function osc52(text: string, tmux: boolean): string {
  const osc = `\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`;
  return tmux ? `\x1bPtmux;${osc.replace(/\x1b/g, "\x1b\x1b")}\x1b\\` : osc;
}

/** The system clipboard command: pbcopy, else wl-copy under Wayland, else xclip; undefined when none is on PATH. */
export function clipboardCommand(env: NodeJS.ProcessEnv, onPath: (command: string) => boolean): string[] | undefined {
  const candidates = [["pbcopy"], ...(env.WAYLAND_DISPLAY ? [["wl-copy"]] : []), ["xclip", "-selection", "clipboard"]];
  return candidates.find(([command]) => onPath(command));
}

const onPath = (command: string) => (process.env.PATH ?? "").split(delimiter).some((dir) => dir && existsSync(join(dir, command)));

/** How long a clipboard command may take before it is killed. */
export const CLIPBOARD_TIMEOUT_MS = 2000;

/**
 * Pipes `text` into the command; a failure only loses this copy. rv-21 #3: a pending write keeps Node alive while the
 * command doesn't read (unref() doesn't cover the pipe), so a stuck one is killed after `timeoutMs` and its stdin destroyed.
 */
export function pipeTo([command, ...args]: string[], text: string, timeoutMs = CLIPBOARD_TIMEOUT_MS) {
  const child = spawn(command, args, { stdio: ["pipe", "ignore", "ignore"] });
  const timer = setTimeout(() => {
    child.stdin.destroy();
    child.kill("SIGKILL");
  }, timeoutMs);
  // The timer alone never keeps Pi running; the pipe does until the timer ends it.
  timer.unref();
  const done = () => clearTimeout(timer);
  child.on("close", done);
  child.on("error", done);
  // EPIPE when the command exits (or is killed) before reading it all.
  child.stdin.on("error", () => {});
  child.stdin.end(text);
  child.unref();
}

/** `1.2 kB`. */
const size = (bytes: number) => (bytes < 1000 ? `${bytes} B` : `${+(bytes / 1000).toFixed(1)} kB`);

export type CopyDeps = { write: (data: string) => void; env?: NodeJS.ProcessEnv; onPath?: (command: string) => boolean; run?: (command: string[], text: string) => void };

/** Copies `text` (the first CLIPBOARD_CAP bytes of it) and says what: `copied 1.2 kB`, `copied first 100 kB`, `nothing to copy`. */
export function copyText(text: string | undefined, deps: CopyDeps): string {
  if (!text) return "nothing to copy";
  const bytes = Buffer.from(text);
  const capped = bytes.length > CLIPBOARD_CAP;
  // rv-21 #5: cut before the character the cap would split: back over UTF-8 continuation bytes (10xxxxxx).
  let end = CLIPBOARD_CAP;
  while (capped && end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  const copied = capped ? bytes.subarray(0, end).toString() : text;
  const env = deps.env ?? process.env;
  deps.write(osc52(copied, !!env.TMUX));
  const command = clipboardCommand(env, deps.onPath ?? onPath);
  if (command) (deps.run ?? pipeTo)(command, copied);
  return capped ? `copied first ${size(CLIPBOARD_CAP)}` : `copied ${size(bytes.length)}`;
}
