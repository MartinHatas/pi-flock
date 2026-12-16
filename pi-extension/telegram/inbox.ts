import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, truncateSync } from "node:fs";
import { join } from "node:path";
import { appendPrivate, logLine, pidAlive, readJson, withFileLockSync, writePrivate } from "./files.ts";
import { origin, readPairing, TELEGRAM_DIR, type Update } from "./pairing.ts";

/**
 * TG-2: where the shared poller puts allowed updates. A route maps a topic (message_thread_id) to its lead session;
 * an update in an open session's topic is a JSON line in `inbox/<sessionId>.jsonl`, anything else in `inbox/_unrouted.jsonl`.
 * Each session reads its own with `readInbox`, from a cursor. All files 0600 in 0700 directories. rv-35: one file per
 * route, `topics/<threadId>.json`, written whole in one rename: two leads registering at once never lose each other's
 * route (one shared file, read and rewritten, did). `topics.json` from before is still read; a route file wins over it.
 */

/**
 * `chatId`: the chat the topic is in (rv-35: thread ids are per chat); absent in routes from before. TG-2c:
 * `publishing` (false after `off`; absent from before: unknown) and the session's `pid` (alive: it still runs), for a
 * message written outside any topic.
 */
export type Topic = {
  sessionId: string; cwd: string; title: string; state: "open" | "closed"; chatId?: number; publishing?: boolean; pid?: number;
  /** rv-42: its consumer takes a message from General (`flock_thread`); absent: an older pi-flock that drops it. */
  generalInput?: boolean;
  /** rv-42: which attachment of the session wrote it: a detach only clears its own. */
  attachment?: string;
  /** MA-18: the code that wrote it (setup lists leads publishing with older code); absent: older still. */
  proto?: number;
  version?: string;
};
export const UNROUTED = "_unrouted";
const legacyTopicsFile = (dir: string) => join(dir, "topics.json");
const routeFile = (dir: string, threadId: number) => join(dir, "topics", `${threadId}.json`);
const inboxFile = (dir: string, name: string) => join(dir, "inbox", `${name}.jsonl`);
/** The poller's commit lock: route changes take it too (TG-5b). */
const routeLock = (dir: string) => join(dir, "commit.lock");
/** A session id is a file name here: anything else is never a path. */
export const safeName = (name: string) => /^[\w.-]+$/.test(name) && !/^\.+$/.test(name);

export function readTopics(dir = TELEGRAM_DIR): Record<string, Topic> {
  const topics: Record<string, Topic> = { ...readJson<Record<string, Topic>>(legacyTopicsFile(dir)) };
  let names: string[] = [];
  try {
    names = readdirSync(join(dir, "topics"));
  } catch {}
  for (const name of names) {
    const thread = /^(\d+)\.json$/.exec(name)?.[1];
    const topic = thread ? readJson<Topic>(join(dir, "topics", name)) : undefined;
    if (thread && topic?.sessionId) topics[thread] = topic;
  }
  return topics;
}

/**
 * TG-3 writes these when it creates and closes a session's topic: its own file, nobody else's route touched. TG-2b: a
 * route naming its chat is written only while that chat is still the paired one, checked under the lock (a stale
 * lead's `on` resuming after a re-pair must not take over the new chat's route with the same thread id). True when written.
 */
export function registerTopic(dir: string, threadId: number, topic: Omit<Topic, "state"> & { state?: Topic["state"] }): boolean {
  return withFileLockSync(routeLock(dir), () => {
    if (topic.chatId !== undefined && readPairing(dir)?.chatId !== topic.chatId) return false;
    writePrivate(routeFile(dir, threadId), `${JSON.stringify({ ...topic, state: topic.state ?? "open" }, null, 2)}\n`);
    return true;
  });
}

/**
 * Closes a route. TG-5b: with `owner`, only the route that chat and session hold (a stale lead quitting after a re-pair
 * must not close the new chat's route that has the same thread id), checked and written under the same lock as
 * registration. True when it closed it.
 */
export function closeTopic(dir: string, threadId: number, owner?: { chatId: number; sessionId: string }): boolean {
  return withFileLockSync(routeLock(dir), () => {
    const topic = readTopics(dir)[threadId];
    if (!topic || (owner && (topic.chatId !== owner.chatId || topic.sessionId !== owner.sessionId))) return false;
    writePrivate(routeFile(dir, threadId), `${JSON.stringify({ ...topic, state: "closed" }, null, 2)}\n`);
    return true;
  });
}

/**
 * TG-2c: the sessions publishing in `chatId` now: open routes of that chat whose session is publishing (not off) and
 * still runs (its pid alive). A route from before (no `publishing`, no `pid`) counts: it can't tell.
 */
export function publishingTopics(topics: Record<string, Topic>, chatId: number): Array<Topic & { threadId: number }> {
  return Object.entries(topics)
    .filter(([, topic]) => topic.state === "open" && topic.chatId === chatId && topic.publishing !== false && (topic.pid === undefined || pidAlive(topic.pid)) && safeName(topic.sessionId))
    .map(([thread, topic]) => ({ ...topic, threadId: Number(thread) }));
}

/**
 * rv-42: a session stops reading its topic (a session switch, a reload): its route stays open but not publishing,
 * written only while it is still that attachment's (a newer one, a reload in the same process, keeps its own). Under
 * the commit lock, like registration. True when it wrote.
 */
export function detachTopic(dir: string, threadId: number, owner: { chatId: number; sessionId: string; attachment: string }): boolean {
  return withFileLockSync(routeLock(dir), () => {
    const topic = readTopics(dir)[threadId];
    if (!topic || topic.attachment !== owner.attachment || topic.chatId !== owner.chatId || topic.sessionId !== owner.sessionId || topic.publishing === false) return false;
    writePrivate(routeFile(dir, threadId), `${JSON.stringify({ ...topic, publishing: false }, null, 2)}\n`);
    return true;
  });
}

/** TG-2c: every update in `_unrouted.jsonl` (nobody reads it with a cursor), for status counts. */
export function readUnrouted(dir: string): Update[] {
  const text = readBytes(inboxFile(dir, UNROUTED)).toString("utf8");
  return text.split("\n").slice(0, -1).flatMap((line) => {
    try {
      return [JSON.parse(line) as Update];
    } catch {
      return [];
    }
  });
}

/**
 * TG-2c: takes this topic's updates out of `_unrouted.jsonl` (an older poller that didn't know its route filed them
 * there), under the commit lock the poller appends with. The caller lists them; they are never run.
 */
export function takeUnrouted(dir: string, threadId: number, chatId: number): Update[] {
  return withFileLockSync(routeLock(dir), () => {
    const file = inboxFile(dir, UNROUTED);
    const bytes = readBytes(file);
    const complete = bytes.lastIndexOf(0x0a) + 1;
    if (!complete) return [];
    const keep: string[] = [];
    const taken: Update[] = [];
    for (const line of bytes.subarray(0, complete).toString("utf8").split("\n")) {
      if (!line) continue;
      let update: Update | undefined;
      try {
        update = JSON.parse(line) as Update;
      } catch {}
      if (update && threadOf(update) === threadId && origin(update).chat?.id === chatId) taken.push(update);
      else keep.push(line);
    }
    if (taken.length) writePrivate(file, keep.map((line) => `${line}\n`).join("") + bytes.subarray(complete).toString("utf8"));
    return taken;
  });
}

/** The topic an update belongs to: a message's, or a pressed button's message's. Reactions carry none. */
export const threadOf = (update: Update): number | undefined =>
  (update.message ?? update.edited_message)?.message_thread_id ?? update.callback_query?.message?.message_thread_id;

/** The inbox's bytes, or an empty buffer when there is none yet. */
function readBytes(file: string): Buffer {
  try {
    return readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return Buffer.alloc(0);
    throw error;
  }
}

/** The update_id of the last readable complete line, or -1. */
function lastId(complete: string): { id: number; epoch: number } {
  const lines = complete.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const update = JSON.parse(lines[i]) as Update;
      if (typeof update.update_id === "number") return { id: update.update_id, epoch: epochOf(update) };
    } catch {}
  }
  return { id: -1, epoch: 0 };
}

/**
 * TG-2b: the update_id sequence an update belongs to. Telegram may restart update ids lower after a week without
 * updates; the poller then starts a new epoch (offset.json) and stamps each update it files with it (`flock_epoch`,
 * absent: 0), so ordering and de-duplication compare (epoch, update_id), never update_id alone.
 */
export const epochOf = (update: Update) => (update as { flock_epoch?: number }).flock_epoch ?? 0;

/**
 * Appends updates to `inbox/<name>.jsonl`, skipping update_ids at or below the last one written in the same epoch:
 * delivery is at least once (a takeover may read a batch again), update_ids only grow within an epoch (TG-2b). An unfinished last line (an append cut short) is cut
 * off first, so the replay starts on a line of its own. The poller calls it under its commit lock. Returns how many
 * were written.
 */
export function appendToInbox(dir: string, name: string, updates: Update[], epoch = 0): number {
  const file = inboxFile(dir, name);
  // shortcut: reads the whole inbox each batch; keep a tail read or an index once inboxes reach megabytes.
  const bytes = readBytes(file);
  const complete = bytes.lastIndexOf(0x0a) + 1;
  if (complete < bytes.length) truncateSync(file, complete);
  const last = lastId(bytes.subarray(0, complete).toString("utf8"));
  const fresh = updates.filter((update) => epoch > last.epoch || (epoch === last.epoch && update.update_id > last.id));
  if (fresh.length) appendPrivate(file, fresh.map((update) => `${JSON.stringify(epoch ? { ...update, flock_epoch: epoch } : update)}\n`).join(""));
  return fresh.length;
}

/** The updates written to this session's inbox since the last call (complete lines only); advances its cursor. */
export function readInbox(sessionId: string, dir = TELEGRAM_DIR): Update[] {
  if (!safeName(sessionId)) return [];
  const file = inboxFile(dir, sessionId);
  const cursorFile = join(dir, "inbox", `${sessionId}.cursor`);
  const cursor = Number(readJson<number>(cursorFile)) || 0;
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  let chunk: Buffer;
  try {
    const size = fstatSync(fd).size;
    chunk = Buffer.alloc(Math.max(0, size - cursor));
    readSync(fd, chunk, 0, chunk.length, cursor);
  } finally {
    closeSync(fd);
  }
  const end = chunk.lastIndexOf(0x0a);
  if (end < 0) return [];
  const updates: Update[] = [];
  for (const line of chunk.subarray(0, end).toString("utf8").split("\n")) {
    if (!line) continue;
    try {
      updates.push(JSON.parse(line) as Update);
    } catch {
      // Never stuck on one bad line: skipped, and the cursor moves past it.
      logLine(dir, `skipped an unreadable line in inbox ${sessionId}`);
    }
  }
  writePrivate(cursorFile, String(cursor + end + 1));
  return updates;
}
