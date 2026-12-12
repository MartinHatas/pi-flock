import { closeSync, openSync, readFileSync, readSync, fstatSync } from "node:fs";
import { join } from "node:path";
import { appendPrivate, readJson, writePrivate } from "./files.ts";
import { TELEGRAM_DIR, type Update } from "./pairing.ts";

/**
 * TG-2: where the shared poller puts allowed updates. `topics.json` maps a topic (message_thread_id) to its lead session;
 * an update in an open session's topic is a JSON line in `inbox/<sessionId>.jsonl`, anything else in `inbox/_unrouted.jsonl`.
 * Each session reads its own with `readInbox`, from a cursor. All files 0600 in 0700 directories.
 */

export type Topic = { sessionId: string; cwd: string; title: string; state: "open" | "closed" };
export const UNROUTED = "_unrouted";
const topicsFile = (dir: string) => join(dir, "topics.json");
const inboxFile = (dir: string, name: string) => join(dir, "inbox", `${name}.jsonl`);
/** A session id is a file name here: anything else is never a path. */
export const safeName = (name: string) => /^[\w.-]+$/.test(name) && !/^\.+$/.test(name);

export const readTopics = (dir = TELEGRAM_DIR): Record<string, Topic> => readJson<Record<string, Topic>>(topicsFile(dir)) ?? {};

/** TG-3 writes these when it creates and closes a session's topic. */
export function registerTopic(dir: string, threadId: number, topic: Omit<Topic, "state"> & { state?: Topic["state"] }): void {
  writePrivate(topicsFile(dir), `${JSON.stringify({ ...readTopics(dir), [threadId]: { ...topic, state: topic.state ?? "open" } }, null, 2)}\n`);
}

export function closeTopic(dir: string, threadId: number): void {
  const topics = readTopics(dir);
  if (!topics[threadId]) return;
  topics[threadId] = { ...topics[threadId], state: "closed" };
  writePrivate(topicsFile(dir), `${JSON.stringify(topics, null, 2)}\n`);
}

/** The topic an update belongs to: a message's, or a pressed button's message's. Reactions carry none. */
export const threadOf = (update: Update): number | undefined =>
  (update.message ?? update.edited_message)?.message_thread_id ?? update.callback_query?.message?.message_thread_id;

/** The update_id of the inbox's last complete line, or -1. */
function lastId(file: string): number {
  // shortcut: reads the whole inbox each batch; keep a tail read or an index once inboxes reach megabytes.
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return -1;
    throw error;
  }
  const last = text.slice(0, text.lastIndexOf("\n")).split("\n").at(-1);
  try {
    return last ? (JSON.parse(last) as Update).update_id : -1;
  } catch {
    return -1;
  }
}

/**
 * Appends updates to `inbox/<name>.jsonl`, skipping update_ids at or below the last one written: delivery is
 * at least once (a takeover may read a batch again), update_ids only grow. Returns how many were written.
 */
export function appendToInbox(dir: string, name: string, updates: Update[]): number {
  const file = inboxFile(dir, name);
  const after = lastId(file);
  const fresh = updates.filter((update) => update.update_id > after);
  if (fresh.length) appendPrivate(file, fresh.map((update) => `${JSON.stringify(update)}\n`).join(""));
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
  const updates = chunk.subarray(0, end).toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Update);
  writePrivate(cursorFile, String(cursor + end + 1));
  return updates;
}
