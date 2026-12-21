import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LockBusyError, logLine, withFileLock } from "./files.ts";

/**
 * TG-9: the chat-wide pacer. Every lead posts to one chat, and Telegram limits a chat (about 20 messages a minute), so
 * every flock process reserves each send's slot in `pace.json` under a lock like flood.json's: the slot is
 * max(now, next), and `next` moves one gap past it. Slots are unique and ordered across processes and topics. Right
 * before its request a send claims dispatch (rv-72): it goes only a gap after the chat's `last` dispatch, so slots that
 * wake late together (a stalled process) still go a gap apart. The lock is taken without blocking the event loop.
 * A file that can't be used paces nothing (logged once); a missing or corrupt one is no backlog and is written again
 * (logged once); a `next` more than 5 min ahead (clock skew, a bug) is taken as now + gap.
 */

export const PACE_FILE = "pace.json";
/** The chat's send gap: 20 a minute. */
export const PACE_GAP_MS = 3_000;
/** A message waits at most this for its slot; past it the send fails (paced) and is counted like a flood drop. */
export const MAX_PACE_WAIT_MS = 60_000;
/** A `next` further ahead than this is clock skew or a bug: clamped to now + gap. */
export const MAX_AHEAD_MS = 5 * 60_000;
/** The lock is held for one read and one write: one older than this is a frozen or dead holder's, and broken. */
export const PACE_LOCK_STALE_MS = 1_000;
/**
 * rv-72: a send waits at most this for the lock, past the stale break, then goes unpaced (logged once): fail-open like
 * a corrupt file, because a lock still busy then is broken beyond what pacing can fix, and holding every lead's
 * messages on it would lose them.
 */
export const PACE_LOCK_MS = 1_500;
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
type State = { next: number; last?: number };

const warned = new Set<string>();
const once = (dir: string, kind: string, line: string) => {
  if (warned.has(`${kind}:${dir}`)) return;
  warned.add(`${kind}:${dir}`);
  logLine(dir, line);
};

/** The state on disk; a missing or corrupt file is no backlog (logged once each). Throws when unreadable. */
async function readState(dir: string): Promise<State> {
  let text: string;
  try {
    text = await readFile(join(dir, PACE_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    once(dir, "missing", `chat pacing: no ${PACE_FILE}: no backlog, the file is written now`);
    return { next: 0 };
  }
  try {
    const { next, last } = JSON.parse(text) as { next?: unknown; last?: unknown };
    if (typeof next === "number" && Number.isFinite(next)) return { next, ...(typeof last === "number" && Number.isFinite(last) ? { last } : {}) };
  } catch {}
  once(dir, "corrupt", `chat pacing: ${PACE_FILE} is corrupt: this send goes unpaced and the file is written again`);
  return { next: 0 };
}

let temps = 0;
/** 0600 through a unique temp file and a rename (files.ts `writePrivate`, without blocking the event loop). */
async function writeState(dir: string, state: State): Promise<void> {
  const file = join(dir, PACE_FILE);
  const temp = `${file}.${process.pid}.${++temps}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** `fn` under the pace lock; undefined when the pacer can't be used (logged once): the send goes unpaced. */
async function locked<T>(dir: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  try {
    return await withFileLock(join(dir, `${PACE_FILE}.lock`), fn, { staleMs: PACE_LOCK_STALE_MS, boundMs: PACE_LOCK_MS, signal });
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof LockBusyError) once(dir, "busy", `chat pacing: ${PACE_FILE}.lock busy past ${PACE_LOCK_MS} ms: sends go unpaced while it is`);
    else once(dir, "unusable", `chat pacing: ${PACE_FILE} unusable (${(error as NodeJS.ErrnoException).code ?? "error"}): sends go unpaced`);
    return undefined;
  }
}

/** Reserves this send's slot in the chat; undefined: no pacing for this call. Throws `signal`'s reason when aborted. */
export function reserveSlot(dir: string, options: PaceOptions = {}, signal?: AbortSignal): Promise<Slot | undefined> {
  return locked(dir, async (): Promise<Slot> => {
    // Read under the lock, clock included: another process may have reserved a moment ago.
    const state = await readState(dir);
    const now = Date.now();
    const gap = pacing.gapMs;
    let { next } = state;
    if (next > now + MAX_AHEAD_MS) {
      logLine(dir, `chat pacing: next slot ${Math.round((next - now) / 1000)} s ahead (clock skew?): clamped to one gap`);
      next = now + gap;
    }
    const at = Math.max(now, next);
    const wait = at - now;
    if (options.coalesce ? wait > gap : wait > (options.maxWaitMs ?? MAX_PACE_WAIT_MS)) return { refused: options.coalesce ? "yield" : "late", next };
    await writeState(dir, { ...state, next: at + gap });
    return { at };
  }, signal);
}

/**
 * rv-72: claims the chat's dispatch right before the request: 0 when it may go now (recorded as `last`), else how long
 * until a gap after the last dispatch. Undefined: no pacing. Throws `signal`'s reason when aborted.
 */
export function claimDispatch(dir: string, signal?: AbortSignal): Promise<number | undefined> {
  return locked(dir, async () => {
    const state = await readState(dir);
    const now = Date.now();
    const gap = pacing.gapMs;
    // A `last` in the future is skew: it holds nothing up.
    const wait = state.last !== undefined && state.last <= now ? state.last + gap - now : 0;
    if (wait > 0) return wait;
    // A reservation made from here on lands a gap after this dispatch at the earliest.
    await writeState(dir, { next: Math.min(Math.max(state.next, now + gap), now + MAX_AHEAD_MS), last: now });
    return 0;
  }, signal);
}

type Waiting = { at: number; gone: Promise<void> };
/** rv-72: this process's sends holding a slot, per dir, in slot order. */
const holders = new Map<string, Waiting[]>();

/**
 * rv-72: a send's place among this process's sends with a slot, so they claim dispatch in slot order (FIFO) even when
 * their timers fire late together or out of order. `ahead()` resolves once every send with an earlier slot went or
 * gave up; `leave()` (always, in a `finally`) lets the next one go.
 */
export function takeTurn(dir: string, at: number): { ahead: () => Promise<void>; leave: () => void } {
  const list = holders.get(dir) ?? [];
  holders.set(dir, list);
  let finish!: () => void;
  const mine: Waiting = { at, gone: new Promise<void>((resolve) => (finish = resolve)) };
  const after = list.findIndex((other) => other.at > at);
  list.splice(after < 0 ? list.length : after, 0, mine);
  return {
    ahead: async () => {
      for (let before = list.slice(0, list.indexOf(mine)); before.length; before = list.slice(0, list.indexOf(mine))) await Promise.all(before.map((other) => other.gone));
    },
    leave: () => {
      const index = list.indexOf(mine);
      if (index >= 0) list.splice(index, 1);
      if (!list.length && holders.get(dir) === list) holders.delete(dir);
      finish();
    },
  };
}

/** A call that didn't go for the chat's pacing: yielded (coalescing), past its bound, or its wait aborted (a stop). */
export const isPaced = (error: unknown): boolean => (error as { paced?: unknown })?.paced === true;
