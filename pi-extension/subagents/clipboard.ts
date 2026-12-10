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

/** Pipes `text` into the command; a failure only loses this copy. */
function run([command, ...args]: string[], text: string) {
  const child = spawn(command, args, { stdio: ["pipe", "ignore", "ignore"] });
  child.on("error", () => {});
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
  // A cut through a multi-byte character decodes to U+FFFD: drop it.
  const copied = capped ? bytes.subarray(0, CLIPBOARD_CAP).toString().replace(/\uFFFD$/, "") : text;
  const env = deps.env ?? process.env;
  deps.write(osc52(copied, !!env.TMUX));
  const command = clipboardCommand(env, deps.onPath ?? onPath);
  if (command) (deps.run ?? run)(command, copied);
  return capped ? `copied first ${size(CLIPBOARD_CAP)}` : `copied ${size(bytes.length)}`;
}
