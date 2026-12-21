import { appendFileSync, chmodSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, type Stats } from "node:fs";
import { mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { redact } from "./client.ts";

/** TG-2: the private files under `~/.pi/flock/telegram`: directories 0700, files 0600. */

/** `dir` and its missing parents, 0700. */
export function privateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

let temps = 0;
/** Writes `file` (0600) through a unique temp file and a rename, so readers and racing writers never see half of it. */
export function writePrivate(file: string, data: string): void {
  privateDir(dirname(file));
  const temp = `${file}.${process.pid}.${++temps}.tmp`;
  try {
    writeFileSync(temp, data, { mode: 0o600 });
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/** Appends to `file`, created 0600. */
export function appendPrivate(file: string, data: string): void {
  privateDir(dirname(file));
  appendFileSync(file, data, { mode: 0o600 });
}

/** Parsed JSON, or undefined when the file is missing or not JSON. */
export function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** Creates `file` (0600) with `data` only if it doesn't exist, content included in one step (a temp file linked in). */
export function createExclusive(file: string, data: string): boolean {
  privateDir(dirname(file));
  const temp = `${file}.${process.pid}.${++temps}.new`;
  writeFileSync(temp, data, { mode: 0o600 });
  try {
    linkSync(temp, file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    rmSync(temp, { force: true });
  }
}

/** One line in `telegram.log`, redacted; ids and kinds only, never message text. Never throws. */
export function logLine(dir: string, line: string): void {
  try {
    appendPrivate(join(dir, "telegram.log"), `${new Date().toISOString()} ${redact(line)}\n`);
  } catch {
    // The log must never stop the poller or a reader.
  }
}

export const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const pause = new Int32Array(new SharedArrayBuffer(4));
/**
 * One try at `lock`: `taken`; `retry` (it went, or was stale and is broken now); `wait` (held). The lock file is
 * `{ pid, at }`, broken when its holder died or held it past `staleMs`; rv-68: one that doesn't read as one (corrupt, or
 * `at` in the future) is stale once its file is older than `staleMs`.
 */
function tryLock(lock: string, staleMs: number): "taken" | "retry" | "wait" {
  if (createExclusive(lock, JSON.stringify({ pid: process.pid, at: Date.now() }))) return "taken";
  let seen: Stats;
  let held: { pid?: unknown; at?: unknown } | undefined;
  try {
    seen = statSync(lock);
    held = readJson(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "retry";
    throw error;
  }
  return judge(lock, seen, held, staleMs);
}

/** A held lock: `wait`, or `retry` once it was stale and is broken now. */
function judge(lock: string, seen: Stats, held: { pid?: unknown; at?: unknown } | undefined, staleMs: number): "retry" | "wait" {
  const now = Date.now();
  const valid = !!held && Number.isInteger(held.pid) && typeof held.at === "number" && held.at <= now + staleMs;
  const stale = valid ? now - (held!.at as number) > staleMs || !pidAlive(held!.pid as number) : now - seen.mtimeMs > staleMs;
  if (!stale) return "wait";
  breakStaleLock(lock, seen.ino);
  return "retry";
}

function holding<T>(lock: string, fn: () => T): T {
  try {
    return fn();
  } finally {
    rmSync(lock, { force: true });
  }
}

/**
 * TG-5b: runs `fn` (synchronous) while holding `lock`, the same exclusive-create lock the poller's commits use; other
 * processes wait in 2 ms steps (blocking: for the poller's commits, never on a send path).
 */
export function withFileLockSync<T>(lock: string, fn: () => T, staleMs = 5_000): T {
  for (;;) {
    const step = tryLock(lock, staleMs);
    if (step === "taken") return holding(lock, fn);
    if (step === "wait") Atomics.wait(pause, 0, 0, 2);
  }
}

/** rv-72: the async lock looks again this often (a holder keeps it for one read and one write). */
const LOCK_POLL_MS = 5;

/** The lock wasn't had within its bound. */
export class LockBusyError extends Error {
  constructor() {
    super("lock busy");
    this.name = "LockBusyError";
  }
}

/**
 * TG-9 / rv-72: the same kind of lock (`{ pid, at }`, broken when stale) without blocking the event loop: every file
 * operation is async (a slow disk never stalls the process), a held lock is looked at every LOCK_POLL_MS, at most
 * `boundMs` (then LockBusyError), and `signal` stops it (its reason is thrown). Its content is written right after the
 * exclusive create: a reader that sees it empty for a moment judges it by its fresh mtime, as held. A broken stale lock
 * goes the sync way (`breakStaleLock`, rare).
 */
export async function withFileLock<T>(lock: string, fn: () => Promise<T>, options: { staleMs: number; boundMs: number; signal?: AbortSignal }): Promise<T> {
  // In this process the callers queue (FIFO) instead of racing for the file; other processes poll for it.
  const before = inProcess.get(lock) ?? Promise.resolve();
  let release!: () => void;
  const tail = before.then(() => new Promise<void>((resolve) => (release = resolve)));
  inProcess.set(lock, tail);
  try {
    await untilAborted(before, options.signal);
    return await lockFile(lock, fn, options, Date.now() + options.boundMs);
  } finally {
    // `release` is set once `before` settled; a caller aborted earlier lets its successor go after `before` all the same.
    void before.then(() => release());
    if (inProcess.get(lock) === tail) void tail.then(() => inProcess.get(lock) === tail && inProcess.delete(lock));
  }
}

const inProcess = new Map<string, Promise<void>>();

/** `promise`, or `signal`'s reason as soon as it aborts. */
function untilAborted(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    void promise.then(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    });
  });
}

async function lockFile<T>(lock: string, fn: () => Promise<T>, options: { staleMs: number; signal?: AbortSignal }, until: number): Promise<T> {
  await mkdir(dirname(lock), { recursive: true, mode: 0o700 });
  for (;;) {
    options.signal?.throwIfAborted();
    const handle = await open(lock, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") return undefined;
      throw error;
    });
    if (handle) {
      try {
        try {
          await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }));
        } finally {
          await handle.close();
        }
        return await fn();
      } finally {
        await rm(lock, { force: true });
      }
    }
    let step: "retry" | "wait";
    try {
      const seen = await stat(lock);
      let held: { pid?: unknown; at?: unknown } | undefined;
      try {
        held = JSON.parse(await readFile(lock, "utf8"));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
      step = judge(lock, seen, held, options.staleMs);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      step = "retry";
    }
    if (Date.now() >= until) throw new LockBusyError();
    if (step === "wait") await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
  }
}

/**
 * rv-68: removes `lock` only if it is still the file judged stale (inode `ino`): it is renamed aside first, and a
 * successor's lock taken by mistake goes back in place.
 * shortcut: a third process creating the lock in the microseconds between the rename and the link back wins it alongside the successor; a lock daemon if that ever matters.
 */
export function breakStaleLock(lock: string, ino: number): void {
  const tomb = `${lock}.${process.pid}.${++temps}.stale`;
  try {
    renameSync(lock, tomb);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    if (statSync(tomb).ino !== ino) {
      try {
        linkSync(tomb, lock);
      } catch {}
    }
  } finally {
    rmSync(tomb, { force: true });
  }
}
