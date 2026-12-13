import { randomUUID } from "node:crypto";
import { rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { BotClient, TelegramError } from "./client.ts";
import { createExclusive, logLine, pidAlive, privateDir, readJson, writePrivate } from "./files.ts";
import { telegramFailed, telegramOk } from "./health.ts";
import { appendToInbox, readTopics, safeName, threadOf, UNROUTED } from "./inbox.ts";
import { hashCode, isAllowed, origin, PAIRED_REPLY, pairCodeIn, pairOnCode, readPairing, readPendingPair, TELEGRAM_DIR, type Update } from "./pairing.ts";

/**
 * TG-2: the shared poller. Telegram allows one getUpdates consumer per bot (a second gets 409), so the lead sessions on a
 * machine share one: whoever holds `poller.lock` polls and writes each allowed update into its session's inbox
 * (inbox.ts); the others check the lock every few seconds and take over when it is released or stale. Runs only while
 * paired or while a pair is pending (`pollWanted`), and never in a child pane.
 *
 * Fencing (rv-26, docs/telegram.md#polling-implementation-tg-2): every change to `poller.lock`, every poll start and
 * every batch commit runs under `commit.lock` (exclusive create) and first re-reads `poller.lock`: it goes ahead only
 * while the lock holds this poller's `instance` and `generation`. A takeover bumps the generation, so a displaced owner
 * can neither poll again nor commit a batch. Each poll records its `pollDeadline` (start + timeout + margin, the
 * client gives up by then); a successor waits for it before its first getUpdates. Remaining assumption: a request
 * leaves this process within `pollMarginMs` of recording its deadline; past that (a frozen lead), Telegram ends the
 * older poll with 409, which a displaced poller reads as a lost lock.
 */

export const POLLER_TIMING = {
  heartbeatMs: 5_000,
  staleMs: 20_000,
  checkMs: 5_000,
  conflictMs: 30_000,
  backoffMs: 1_000,
  maxBackoffMs: 60_000,
  pollSeconds: 25,
  /**
   * TG-2b: after this long without an update the offset is dropped and a new epoch begins. Telegram may restart
   * update ids lower (randomly) after a week without updates; 6 days keeps a margin under that.
   */
  offsetTtlMs: 6 * 24 * 3_600_000,
  /** Added to a poll's timeout for its deadline. */
  pollMarginMs: 5_000,
  /** At least this long between polls that came back empty at once (a proxy not long-polling). */
  minPollMs: 1_000,
  /** A commit lock older than this belongs to a holder that died inside it. */
  commitStaleMs: 5_000,
  closedReplyMs: 10 * 60_000,
};
export type PollerTiming = typeof POLLER_TIMING;
export const ALLOWED_UPDATES = ["message", "edited_message", "callback_query", "message_reaction"];
export const CLOSED_REPLY = "session not running";

/**
 * Who polls. `generation` grows by one on every acquire or takeover; `instance` tells two pollers of one session apart
 * (a reload); `pollDeadline` is when the current poll has surely ended; `released` frees it at once.
 */
export type LockInfo = {
  pid: number;
  sessionId: string;
  heartbeatAt: number;
  generation?: number;
  instance?: string;
  lastPollAt?: number;
  pollDeadline?: number;
  released?: boolean;
};
const lockFile = (dir: string) => join(dir, "poller.lock");
const commitFile = (dir: string) => join(dir, "commit.lock");
const offsetFile = (dir: string) => join(dir, "offset.json");
/** offset.json: `{ offset?, epoch?, lastUpdateAt? }`; from before TG-2b, the file's mtime stands in for lastUpdateAt. */
type OffsetState = { offset?: number; epoch: number; lastUpdateAt: number };
export function readOffset(dir: string): OffsetState {
  const saved = readJson<{ offset?: number; epoch?: number; lastUpdateAt?: number }>(offsetFile(dir));
  let lastUpdateAt = saved?.lastUpdateAt;
  if (typeof lastUpdateAt !== "number") {
    try {
      lastUpdateAt = statSync(offsetFile(dir)).mtimeMs;
    } catch {
      lastUpdateAt = Date.now();
    }
  }
  return { ...(typeof saved?.offset === "number" ? { offset: saved.offset } : {}), epoch: typeof saved?.epoch === "number" ? saved.epoch : 0, lastUpdateAt };
}
const writeOffset = (dir: string, state: Partial<OffsetState>) => writePrivate(offsetFile(dir), `${JSON.stringify(state)}\n`);
const writeLock = (dir: string, lock: LockInfo) => writePrivate(lockFile(dir), JSON.stringify(lock));

export function readLock(dir = TELEGRAM_DIR): LockInfo | undefined {
  const lock = readJson<LockInfo>(lockFile(dir));
  return typeof lock?.pid === "number" && typeof lock.sessionId === "string" && typeof lock.heartbeatAt === "number" ? lock : undefined;
}

/** Free to take: released, no heartbeat for `staleMs`, or its pid is dead. */
export const lockIsFree = (lock: LockInfo, staleMs = POLLER_TIMING.staleMs, now = Date.now()) =>
  !!lock.released || now - lock.heartbeatAt > staleMs || !pidAlive(lock.pid);

/** A reason to poll: a pairing, or a pair waiting for its code. */
export function pollWanted(dir = TELEGRAM_DIR): boolean {
  if (readPairing(dir)) return true;
  const pending = readPendingPair(dir);
  return !!pending && pending.expiresAt > Date.now();
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `fn` (synchronous: nothing else in this process runs inside it) while holding `commit.lock`; other processes wait.
 * shortcut: two processes breaking the same dead holder's lock in the same instant can both enter; that needs a holder
 * to die inside a few-millisecond section first. Upgrade to an flock(2)-style lock if that ever shows up.
 */
async function withCommitLock<T>(dir: string, staleMs: number, fn: () => T): Promise<T> {
  privateDir(dir);
  for (;;) {
    if (createExclusive(commitFile(dir), JSON.stringify({ pid: process.pid, at: Date.now() }))) {
      try {
        return fn();
      } finally {
        rmSync(commitFile(dir), { force: true });
      }
    }
    const held = readJson<{ pid: number; at: number }>(commitFile(dir));
    if (held && (Date.now() - held.at > staleMs || !pidAlive(held.pid))) rmSync(commitFile(dir), { force: true });
    else await wait(5);
  }
}

/** `message`, `callback_query`, …: the update's kind, for the log. */
const kindOf = (update: Update) => Object.keys(update).find((key) => key !== "update_id") ?? "unknown";

type Reply = { chat_id: number; message_thread_id?: number; text: string };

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
  private generation = 0;
  /** A previous owner's poll may be open until then: no getUpdates before it. */
  private notBefore = 0;
  private lastPollAt?: number;
  private offset?: number;
  /** TG-2b: the update_id sequence now (offset.json), and when the last update came. */
  private epoch = 0;
  private lastUpdateAt = 0;
  private backoff = 0;
  private conflict = false;
  private conflictNoticed = false;
  private beating = false;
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

  /** Stops polling (the open poll is aborted and has ended) and releases the lock when it holds it. */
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
        if (Date.now() < this.notBefore) {
          await this.sleep(this.notBefore - Date.now());
          continue;
        }
        await this.pollOnce();
      }
    } catch (error) {
      this.log(`poller stopped: ${(error as Error).message}`);
    } finally {
      await this.release();
      this.finished = true;
    }
  }

  private locked<T>(fn: () => T): Promise<T> {
    return withCommitLock(this.dir, this.t.commitStaleMs, fn);
  }

  /** The lock on disk is this poller's, at its generation. */
  private isMine(lock: LockInfo | undefined): lock is LockInfo {
    return !!lock && !lock.released && lock.instance === this.instance && lock.generation === this.generation;
  }

  private async acquire(): Promise<boolean> {
    const taken = await this.locked(() => {
      const current = readLock(this.dir);
      if (current && current.instance !== this.instance && !lockIsFree(current, this.t.staleMs)) return undefined;
      const generation = (current?.generation ?? 0) + 1;
      // A stale owner's poll may still be open (it froze, or never saw the takeover): wait until it has surely ended.
      // wo-9: the deadline stays on the lock until this poller polls, so a taker after us (we stop, or stall first) waits too.
      const inherited = current?.pollDeadline && current.pollDeadline > Date.now() ? current.pollDeadline : undefined;
      writeLock(this.dir, { pid: this.pid, sessionId: this.sessionId, instance: this.instance, generation, heartbeatAt: Date.now(), ...(inherited ? { pollDeadline: inherited } : {}) });
      return { generation, notBefore: inherited ?? 0 };
    });
    if (!taken) return false;
    this.generation = taken.generation;
    this.notBefore = taken.notBefore;
    this.owner = true;
    this.backoff = 0;
    const saved = readOffset(this.dir);
    this.offset = saved.offset;
    this.epoch = saved.epoch;
    this.lastUpdateAt = saved.lastUpdateAt;
    this.heartbeat = setInterval(() => void this.beat(), this.t.heartbeatMs);
    this.heartbeat.unref?.();
    return true;
  }

  private async beat(): Promise<void> {
    if (!this.owner || this.beating) return;
    this.beating = true;
    try {
      const mine = await this.locked(() => {
        const lock = readLock(this.dir);
        if (!this.isMine(lock)) return false;
        writeLock(this.dir, { ...lock, heartbeatAt: Date.now() });
        return true;
      });
      if (!mine) this.lose();
    } catch (error) {
      this.log(`heartbeat failed: ${(error as Error).message}`);
      this.lose();
    } finally {
      this.beating = false;
    }
  }

  private lose() {
    // rv-28: a failure of the poll this poller no longer makes isn't the switch's to show.
    telegramOk("poller");
    this.owner = false;
    clearInterval(this.heartbeat);
    this.inflight?.abort();
  }

  /** After the last poll has ended: marks the lock released (keeping its generation), so the next poller needs no wait. */
  private async release(): Promise<void> {
    const owned = this.owner;
    this.lose();
    if (!owned) return;
    try {
      await this.locked(() => {
        const lock = readLock(this.dir);
        if (!this.isMine(lock)) return;
        const { pollDeadline, ...rest } = lock;
        // Our own polls have ended; an inherited deadline (we never polled after it) still binds the next poller.
        const inherited = pollDeadline && pollDeadline === this.notBefore && pollDeadline > Date.now() ? { pollDeadline } : {};
        writeLock(this.dir, { ...rest, ...inherited, heartbeatAt: Date.now(), released: true });
      });
    } catch (error) {
      this.log(`lock release failed: ${(error as Error).message}`);
    }
  }

  private async pollOnce(): Promise<void> {
    const started = Date.now();
    const deadline = started + this.t.pollSeconds * 1000 + this.t.pollMarginMs;
    // Fenced start: the deadline goes on our own generation's lock, or we have lost it and stop.
    const fenced = await this.locked(() => {
      const lock = readLock(this.dir);
      if (!this.isMine(lock)) return false;
      writeLock(this.dir, { ...lock, heartbeatAt: Date.now(), lastPollAt: started, pollDeadline: deadline });
      // TG-2b: a week without updates and Telegram may count anew, lower: the old offset would swallow the new ids.
      // Poll without one and take what comes as a new epoch; saved first, so a takeover continues in it.
      if (this.offset !== undefined && started - this.lastUpdateAt >= this.t.offsetTtlMs) {
        this.offset = undefined;
        this.epoch++;
        writeOffset(this.dir, { epoch: this.epoch, lastUpdateAt: this.lastUpdateAt });
        this.log(`offset expired after ${Math.round((started - this.lastUpdateAt) / 86_400_000)} days without updates: epoch ${this.epoch}`);
      }
      return true;
    });
    if (!fenced) return this.lose();
    this.lastPollAt = started;
    const abort = new AbortController();
    this.inflight = abort;
    let updates: Update[];
    try {
      updates = await this.client.call<Update[]>(
        "getUpdates",
        { offset: this.offset, timeout: this.t.pollSeconds, allowed_updates: ALLOWED_UPDATES },
        { timeoutMs: Math.max(1, deadline - Date.now()), signal: abort.signal },
      );
    } catch (error) {
      if (!abort.signal.aborted && !this.stopped) await this.failed(error as TelegramError);
      return;
    } finally {
      this.inflight = undefined;
    }
    if (abort.signal.aborted) return;
    this.backoff = 0;
    this.conflict = false;
    telegramOk("poller");
    if (!updates.length) {
      // A proxy that answers at once instead of long-polling must not spin.
      const left = this.t.minPollMs - (Date.now() - started);
      if (left > 0) await this.sleep(left);
      return;
    }
    // Fenced commit: inboxes, pairing and offset only while the lock on disk is still ours; else the batch is dropped
    // and the new owner reads it again from offset.json.
    const replies = await this.locked(() => {
      if (!this.isMine(readLock(this.dir))) return undefined;
      const out = this.apply(updates);
      this.offset = updates[updates.length - 1].update_id + 1;
      this.lastUpdateAt = Date.now();
      writeOffset(this.dir, { offset: this.offset, epoch: this.epoch, lastUpdateAt: this.lastUpdateAt });
      return out;
    });
    if (!replies) return this.lose();
    for (const reply of replies) await this.send(reply);
  }

  private async failed(error: TelegramError): Promise<void> {
    if (error.code === 409) {
      // Telegram ends the older of two polls with 409: ours, when the lock went to someone else.
      if (!this.isMine(readLock(this.dir))) return this.lose();
      telegramFailed("poller");
      if (!this.conflict) this.log(`getUpdates 409 Conflict: another consumer polls this bot; retrying every ${this.t.conflictMs / 1000} s`);
      this.conflict = true;
      if (!this.conflictNoticed) {
        this.conflictNoticed = true;
        this.notify?.("Telegram: another program polls this bot (409 Conflict). flock keeps the lock and retries every 30 s; stop the other poller to get updates here.", "warning");
      }
      return this.sleep(this.t.conflictMs);
    }
    telegramFailed("poller");
    this.backoff = Math.min(this.backoff ? this.backoff * 2 : this.t.backoffMs, this.t.maxBackoffMs);
    this.log(`getUpdates failed, retrying in ${this.backoff} ms: ${error.message}`);
    return this.sleep(this.backoff);
  }

  /** Synchronous, under the commit lock: pairs, routes or drops each update. Returns the replies to send after. */
  private apply(updates: Update[]): Reply[] {
    const topics = readTopics(this.dir);
    const routed = new Map<string, Update[]>();
    const replies: Reply[] = [];
    let pairing = readPairing(this.dir);
    for (const update of updates) {
      const typed = pairCodeIn(update);
      const pending = typed === undefined ? undefined : readPendingPair(this.dir);
      if (pending && pending.expiresAt > Date.now()) {
        const { from, chat } = update.message as { from: { id: number; username?: string }; chat: { id: number } };
        if (hashCode(typed!) !== pending.codeHash) this.dropped(update, "wrong pair code");
        else if (pairOnCode(this.dir, pending, from, chat)) {
          this.log(`paired user ${from.id}`);
          replies.push({ chat_id: chat.id, text: PAIRED_REPLY });
          pairing = readPairing(this.dir);
        }
        continue;
      }
      if (!isAllowed(update, pairing)) {
        this.dropped(update);
        continue;
      }
      const thread = threadOf(update);
      const route = thread === undefined ? undefined : topics[thread];
      // A route names its chat (rv-35/36); one without (from before) is no route: its session registers again on attach.
      const topic = route && route.chatId === origin(update).chat?.id ? route : undefined;
      const target = topic?.state === "open" && safeName(topic.sessionId) ? topic.sessionId : UNROUTED;
      routed.set(target, [...(routed.get(target) ?? []), update]);
      if (topic?.state === "closed" && this.closedReplyDue(thread!)) replies.push({ chat_id: origin(update).chat!.id, message_thread_id: thread, text: CLOSED_REPLY });
    }
    for (const [name, list] of routed) appendToInbox(this.dir, name, list, this.epoch);
    return replies;
  }

  private closedReplyDue(threadId: number): boolean {
    const last = this.closedReplies.get(threadId);
    if (last !== undefined && Date.now() - last < this.t.closedReplyMs) return false;
    this.closedReplies.set(threadId, Date.now());
    return true;
  }

  private async send(reply: Reply): Promise<void> {
    try {
      await this.client.call("sendMessage", reply);
    } catch (error) {
      this.log(`reply failed: ${(error as Error).message}`);
    }
  }

  /** Kind, sender id and chat type only: never the text. */
  private dropped(update: Update, why?: string) {
    const { from, chat } = origin(update);
    this.log(`dropped ${kindOf(update)} from=${from?.id ?? "-"} chat=${chat?.type ?? "-"}${why ? ` (${why})` : ""}`);
  }

  private log(line: string) {
    logLine(this.dir, line);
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
