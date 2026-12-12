import { randomUUID } from "node:crypto";
import { closeSync, linkSync, openSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { redact, type BotClient, type TelegramError } from "./client.ts";
import { appendPrivate, privateDir, readJson, writePrivate } from "./files.ts";
import { appendToInbox, readTopics, safeName, threadOf, UNROUTED } from "./inbox.ts";
import {
  clearPairing, clearPendingPair, hashCode, isAllowed, origin, PAIRED_REPLY, pairCodeIn, readPairing, readPendingPair, savePairing, TELEGRAM_DIR,
  type Pairing, type Update,
} from "./pairing.ts";

/**
 * TG-2: the shared poller. Telegram allows one getUpdates consumer per bot (a second gets 409), so the lead sessions on a
 * machine share one: whoever holds `poller.lock` polls and writes each allowed update into its session's inbox
 * (inbox.ts); the others check the lock every few seconds and take over when it goes stale. Runs only while paired or
 * while a pair is pending (`pollWanted`), and never in a child pane.
 *
 * Lock rules (docs/telegram.md#polling): created with content in one step (link), heartbeat every 5 s, stale after 20 s
 * without one or when its pid is dead. A takeover renames its own lock over the stale one, then waits `settleMs` (longer
 * than a heartbeat, so an old owner still alive notices and aborts its poll) and re-reads the lock before polling. An
 * owner stops polling once the lock isn't its own, or its own heartbeat is older than `staleMs - heartbeatMs`.
 */

export const POLLER_TIMING = {
  heartbeatMs: 5_000,
  staleMs: 20_000,
  settleMs: 6_000,
  checkMs: 5_000,
  conflictMs: 30_000,
  backoffMs: 1_000,
  maxBackoffMs: 60_000,
  pollSeconds: 25,
  closedReplyMs: 10 * 60_000,
};
export type PollerTiming = typeof POLLER_TIMING;
export const ALLOWED_UPDATES = ["message", "edited_message", "callback_query", "message_reaction"];
export const CLOSED_REPLY = "session not running";

/** `instance` tells two pollers of one session apart (a reload starts a new one before the old one has let go). */
export type LockInfo = { pid: number; sessionId: string; heartbeatAt: number; lastPollAt?: number; instance?: string };
const lockFile = (dir: string) => join(dir, "poller.lock");
const offsetFile = (dir: string) => join(dir, "offset.json");

export function readLock(dir = TELEGRAM_DIR): LockInfo | undefined {
  const lock = readJson<LockInfo>(lockFile(dir));
  return typeof lock?.pid === "number" && typeof lock.sessionId === "string" && typeof lock.heartbeatAt === "number" ? lock : undefined;
}

const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};
export const lockIsStale = (lock: LockInfo, staleMs = POLLER_TIMING.staleMs, now = Date.now()) => now - lock.heartbeatAt > staleMs || !pidAlive(lock.pid);

/** A reason to poll: a pairing, or a pair waiting for its code. */
export function pollWanted(dir = TELEGRAM_DIR): boolean {
  if (readPairing(dir)) return true;
  const pending = readPendingPair(dir);
  return !!pending && pending.expiresAt > Date.now();
}

/** `message`, `callback_query`, …: the update's kind, for the log. */
const kindOf = (update: Update) => Object.keys(update).find((key) => key !== "update_id") ?? "unknown";

export type PollerOptions = {
  client: BotClient;
  sessionId: string;
  dir?: string;
  pid?: number;
  /** One-time TUI notices (a foreign poller's 409). */
  notify?: (message: string, type?: "info" | "warning" | "error") => void;
  timing?: Partial<PollerTiming>;
};

export class Poller {
  readonly sessionId: string;
  private readonly dir: string;
  private readonly client: BotClient;
  private readonly pid: number;
  private readonly t: PollerTiming;
  private readonly notify?: PollerOptions["notify"];
  private readonly instance = randomUUID();
  private started = false;
  private finished = false;
  private stopped = false;
  private owner = false;
  private lastBeat = 0;
  private lastPollAt?: number;
  private offset?: number;
  private backoff = 0;
  private conflict = false;
  private conflictNoticed = false;
  private inflight?: AbortController;
  private heartbeat?: ReturnType<typeof setInterval>;
  private readonly stopper = new AbortController();
  /** Thread → when it last got "session not running". */
  private readonly closedReplies = new Map<number, number>();
  done: Promise<void> = Promise.resolve();

  constructor(options: PollerOptions) {
    this.client = options.client;
    this.sessionId = options.sessionId;
    this.dir = options.dir ?? TELEGRAM_DIR;
    this.pid = options.pid ?? process.pid;
    this.t = { ...POLLER_TIMING, ...options.timing };
    this.notify = options.notify;
  }

  get isOwner() {
    return this.owner;
  }
  get running() {
    return this.started && !this.finished;
  }

  start(): this {
    if (!this.started) {
      this.started = true;
      this.done = this.run();
    }
    return this;
  }

  /** Stops polling and releases the lock when it holds it. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.stopper.abort();
    this.inflight?.abort();
    await this.done;
  }

  private async run(): Promise<void> {
    try {
      while (!this.stopped && pollWanted(this.dir)) {
        if (!this.owner) {
          if (!(await this.acquire())) await this.sleep(this.t.checkMs);
          continue;
        }
        // Fencing: never poll on a lock that isn't ours any more.
        if (!this.ours(readLock(this.dir))) {
          this.lose();
          continue;
        }
        await this.pollOnce();
      }
    } catch (error) {
      this.log(`poller stopped: ${(error as Error).message}`);
    } finally {
      this.release();
      this.finished = true;
    }
  }

  private mine(): LockInfo {
    return { pid: this.pid, sessionId: this.sessionId, heartbeatAt: Date.now(), ...(this.lastPollAt ? { lastPollAt: this.lastPollAt } : {}), instance: this.instance };
  }
  private ours(lock: LockInfo | undefined) {
    return !!lock && lock.pid === this.pid && lock.sessionId === this.sessionId && lock.instance === this.instance;
  }

  private async acquire(): Promise<boolean> {
    privateDir(this.dir);
    const file = lockFile(this.dir);
    // Exclusive create, content included: link a written temp file to the lock name (fails when it exists).
    const temp = `${file}.${this.instance}.new`;
    rmSync(temp, { force: true });
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeSync(fd, JSON.stringify(this.mine()));
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temp, file);
      this.become();
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      rmSync(temp, { force: true });
    }
    const current = readLock(this.dir);
    if (current && !this.ours(current) && !lockIsStale(current, this.t.staleMs)) return false;
    // Stale, unreadable, or ours from before we lost it: rename ours over it, give racers and an old owner time, re-read.
    writePrivate(file, JSON.stringify(this.mine()));
    await this.sleep(this.t.settleMs);
    if (this.stopped || !this.ours(readLock(this.dir))) return false;
    this.become();
    return true;
  }

  private become() {
    this.owner = true;
    this.lastBeat = Date.now();
    this.backoff = 0;
    this.offset = readJson<{ offset?: number }>(offsetFile(this.dir))?.offset;
    this.heartbeat = setInterval(() => this.beat(), this.t.heartbeatMs);
    this.heartbeat.unref?.();
  }

  private beat() {
    if (!this.owner) return;
    try {
      const now = Date.now();
      // Our last beat is older than a taker waits for: the lock may be someone else's by now, whatever the file says.
      if (now - this.lastBeat > this.t.staleMs - this.t.heartbeatMs || !this.ours(readLock(this.dir))) return this.lose();
      writePrivate(lockFile(this.dir), JSON.stringify(this.mine()));
      this.lastBeat = now;
    } catch (error) {
      this.log(`heartbeat failed: ${(error as Error).message}`);
      this.lose();
    }
  }

  private lose() {
    this.owner = false;
    clearInterval(this.heartbeat);
    this.inflight?.abort();
  }

  private release() {
    const owned = this.owner;
    this.lose();
    try {
      if (owned && this.ours(readLock(this.dir))) rmSync(lockFile(this.dir), { force: true });
    } catch (error) {
      this.log(`lock release failed: ${(error as Error).message}`);
    }
  }

  private async pollOnce(): Promise<void> {
    const abort = new AbortController();
    this.inflight = abort;
    let updates: Update[];
    try {
      updates = await this.client.call<Update[]>(
        "getUpdates",
        { offset: this.offset, timeout: this.t.pollSeconds, allowed_updates: ALLOWED_UPDATES },
        { timeoutMs: (this.t.pollSeconds + 10) * 1000, signal: abort.signal },
      );
    } catch (error) {
      if (!abort.signal.aborted && !this.stopped) await this.failed(error as TelegramError);
      return;
    } finally {
      this.inflight = undefined;
    }
    // Lost the lock meanwhile: the new owner reads these again from offset.json.
    if (!this.owner || abort.signal.aborted) return;
    this.lastPollAt = Date.now();
    this.backoff = 0;
    this.conflict = false;
    if (!updates.length) return;
    await this.handle(updates);
    // Only after the inboxes have them (at least once), and never by a poller that lost the lock while handling.
    if (!this.owner) return;
    this.offset = updates[updates.length - 1].update_id + 1;
    writePrivate(offsetFile(this.dir), `${JSON.stringify({ offset: this.offset })}\n`);
  }

  private async failed(error: TelegramError): Promise<void> {
    if (error.code === 409) {
      if (!this.conflict) this.log(`getUpdates 409 Conflict: another consumer polls this bot; retrying every ${this.t.conflictMs / 1000} s`);
      this.conflict = true;
      if (!this.conflictNoticed) {
        this.conflictNoticed = true;
        this.notify?.("Telegram: another program polls this bot (409 Conflict). flock keeps the lock and retries every 30 s; stop the other poller to get updates here.", "warning");
      }
      return this.sleep(this.t.conflictMs);
    }
    this.backoff = Math.min(this.backoff ? this.backoff * 2 : this.t.backoffMs, this.t.maxBackoffMs);
    this.log(`getUpdates failed, retrying in ${this.backoff} ms: ${error.message}`);
    return this.sleep(this.backoff);
  }

  /** Pairs, routes or drops each update; inboxes first, replies after. */
  private async handle(updates: Update[]): Promise<void> {
    const topics = readTopics(this.dir);
    const routed = new Map<string, Update[]>();
    const closed: Array<{ chatId: number; threadId: number }> = [];
    let pairing = readPairing(this.dir);
    for (const update of updates) {
      if (await this.pair(update)) {
        pairing = readPairing(this.dir);
        continue;
      }
      if (!isAllowed(update, pairing)) {
        this.dropped(update);
        continue;
      }
      const thread = threadOf(update);
      const topic = thread === undefined ? undefined : topics[thread];
      const target = topic?.state === "open" && safeName(topic.sessionId) ? topic.sessionId : UNROUTED;
      routed.set(target, [...(routed.get(target) ?? []), update]);
      if (topic?.state === "closed") closed.push({ chatId: origin(update).chat!.id, threadId: thread! });
    }
    for (const [name, list] of routed) appendToInbox(this.dir, name, list);
    for (const reply of closed) await this.closedReply(reply);
  }

  /** A `/pair <code>` while a pair is pending: pairs on the right code, drops a wrong one. False: not a pair message. */
  private async pair(update: Update): Promise<boolean> {
    const typed = pairCodeIn(update);
    const pending = typed === undefined ? undefined : readPendingPair(this.dir);
    if (!pending || pending.expiresAt <= Date.now()) return false;
    if (hashCode(typed!) !== pending.codeHash) {
      this.dropped(update, "wrong pair code");
      return true;
    }
    const { from, chat } = update.message as { from: { id: number; username?: string }; chat: { id: number } };
    const previous = readPairing(this.dir);
    const pairing: Pairing = { userId: from.id, chatId: chat.id, ...(from.username ? { username: from.username } : {}), pairedAt: new Date().toISOString() };
    savePairing(this.dir, pairing);
    // Revoked (pending gone) or replaced by a newer pair while it was written: undo, say nothing.
    const now = readPendingPair(this.dir);
    if (now?.codeHash !== pending.codeHash) {
      if (now && previous) savePairing(this.dir, previous);
      else clearPairing(this.dir);
      return true;
    }
    clearPendingPair(this.dir, pending.codeHash);
    this.log(`paired user ${from.id}`);
    try {
      await this.client.call("sendMessage", { chat_id: chat.id, text: PAIRED_REPLY });
    } catch (error) {
      this.log(`pair reply failed: ${(error as Error).message}`);
    }
    return true;
  }

  private async closedReply({ chatId, threadId }: { chatId: number; threadId: number }): Promise<void> {
    const last = this.closedReplies.get(threadId);
    if (last !== undefined && Date.now() - last < this.t.closedReplyMs) return;
    this.closedReplies.set(threadId, Date.now());
    try {
      await this.client.call("sendMessage", { chat_id: chatId, message_thread_id: threadId, text: CLOSED_REPLY });
    } catch (error) {
      this.log(`closed-topic reply failed: ${(error as Error).message}`);
    }
  }

  /** Kind, sender id and chat type only: never the text. */
  private dropped(update: Update, why?: string) {
    const { from, chat } = origin(update);
    this.log(`dropped ${kindOf(update)} from=${from?.id ?? "-"} chat=${chat?.type ?? "-"}${why ? ` (${why})` : ""}`);
  }

  private log(line: string) {
    try {
      appendPrivate(join(this.dir, "telegram.log"), `${new Date().toISOString()} ${redact(line)}\n`);
    } catch {
      // The log must never stop the poller.
    }
  }

  /** Sleeps `ms`, or until stop. */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const signal = this.stopper.signal;
      if (signal.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    });
  }
}

/** This process's poller: one at a time, in lead sessions only. */
let current: Poller | undefined;
export const currentPoller = () => current;

/** Starts this process's poller when there is a reason to poll; undefined in a child pane or without one. */
export function startPoller(options: PollerOptions): Poller | undefined {
  if (process.env.PI_SUBAGENT_SESSION) return undefined;
  if (current?.running) return current;
  if (!pollWanted(options.dir ?? TELEGRAM_DIR)) return undefined;
  current = new Poller(options).start();
  return current;
}

export async function stopPoller(): Promise<void> {
  const poller = current;
  current = undefined;
  await poller?.stop();
}
