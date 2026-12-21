import { readFileSync } from "node:fs";
import { join } from "node:path";
import { logLine, withFileLockSync, writePrivate } from "./files.ts";

/**
 * TG-9: the chat-wide pacer. Every lead posts to one chat, and Telegram limits a chat (about 20 messages a minute), so
 * every flock process reserves each send's slot in `pace.json` (`{ next }`: the next free slot, epoch ms) under a lock
 * like flood.json's: the slot is max(now, next), and `next` moves one gap past it. Slots are unique and ordered across
 * processes and topics. A file that can't be read or written paces nothing (logged once); a missing or corrupt one is
 * taken as no backlog and written again; a `next` more than 5 min ahead (clock skew, a bug) is taken as now + gap.
 */

export const PACE_FILE = "pace.json";
/** The chat's send gap: 20 a minute. */
export const PACE_GAP_MS = 3_000;
/** A message waits at most this for its slot; past it the send fails (paced) and is counted like a flood drop. */
export const MAX_PACE_WAIT_MS = 60_000;
/** A `next` further ahead than this is clock skew or a bug: clamped to now + gap. */
export const MAX_AHEAD_MS = 5 * 60_000;
/** The gap in force (the test harness sets 0, so suites not about pacing run unpaced; test/helpers.ts). */
export const pacing = { gapMs: PACE_GAP_MS };

/** Not paced: reads (getUpdates, getMe, getChat, …), a button's answer (per user, its UX can't wait), the bot's own settings. */
const UNPACED = new Set(["answerCallbackQuery", "setMySettings"]);
export const isPacedMethod = (method: string) => !method.startsWith("get") && !UNPACED.has(method);

/** `at`: the reserved slot; `refused`: none taken (a coalescing send behind more than one gap, or a message past its bound). */
export type Slot = { at: number } | { refused: "yield" | "late"; next: number };
/**
 * `coalesce`: a latest-wins send (the card, the topic name, a receipt): it takes a slot only within one gap, else it
 * yields to the messages queued ahead and its caller sends the latest later. `maxWaitMs`: a message's bound.
 */
export type PaceOptions = { coalesce?: boolean; maxWaitMs?: number };

const warned = new Set<string>();
const once = (dir: string, kind: string, line: string) => {
  if (warned.has(`${kind}:${dir}`)) return;
  warned.add(`${kind}:${dir}`);
  logLine(dir, line);
};

/** The `next` on disk: 0 when missing; undefined when corrupt. Throws when unreadable. */
function readNext(file: string): number | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  try {
    const next = (JSON.parse(text) as { next?: unknown })?.next;
    return typeof next === "number" && Number.isFinite(next) ? next : undefined;
  } catch {
    return undefined;
  }
}

/** Reserves this send's slot in the chat; undefined: no pacing for this call (the file can't be used; logged once). */
export function reserveSlot(dir: string, options: PaceOptions = {}): Slot | undefined {
  const file = join(dir, PACE_FILE);
  try {
    return withFileLockSync(`${file}.lock`, () => {
      // Read under the lock, clock included: another process may have reserved a moment ago.
      const now = Date.now();
      const gap = pacing.gapMs;
      let next = readNext(file);
      if (next === undefined) {
        once(dir, "corrupt", `chat pacing: ${PACE_FILE} is corrupt: this send goes unpaced and the file is written again`);
        next = 0;
      }
      if (next > now + MAX_AHEAD_MS) {
        logLine(dir, `chat pacing: next slot ${Math.round((next - now) / 1000)} s ahead (clock skew?): clamped to one gap`);
        next = now + gap;
      }
      const at = Math.max(now, next);
      const wait = at - now;
      if (options.coalesce ? wait > gap : wait > (options.maxWaitMs ?? MAX_PACE_WAIT_MS)) return { refused: options.coalesce ? "yield" : "late", next };
      writePrivate(file, `${JSON.stringify({ next: at + gap })}\n`);
      return { at };
    });
  } catch (error) {
    once(dir, "unusable", `chat pacing: ${PACE_FILE} unusable (${(error as NodeJS.ErrnoException).code ?? "error"}): sends go unpaced`);
    return undefined;
  }
}

/** A call that didn't go for the chat's pacing: yielded (coalescing), past its bound, or its wait aborted (a quit). */
export const isPaced = (error: unknown): boolean => (error as { paced?: unknown })?.paced === true;
