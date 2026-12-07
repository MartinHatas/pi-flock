/**
 * Child side of the inbox. The parent publishes each order, answer, info or
 * cancel as its own file in `${session}.inbox.d/` (temp file, then rename);
 * the child reads, delivers and deletes them in name order. Nothing is ever
 * appended to a file the reader moves.
 *
 * Legacy: a child started before the inbox dir existed reads only the single
 * appended `${session}.inbox` file. The parent keeps writing that file until
 * the child creates `.inbox.d/` (the marker, see openInbox); this child moves
 * any legacy file into the dir and imports it once in-flight appends are done.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { enqueue, parseInbox, queuedFiles, type InboxMessage } from "./reports.ts";

/** Prefix of every orchestrator message the child submits (`[orchestrator order wo-7]`, `[orchestrator answer]`, …). */
export const ORCHESTRATOR_MARKER = "[orchestrator";

/** A legacy batch is imported once it is this old: any append that opened the file before the move has finished. */
export const LEGACY_GRACE_MS = 1000;

/** The text the child's model sees for one inbox message. */
export function formatInboxMessage(message: InboxMessage): string {
  if (message.kind === "answer") return `[orchestrator answer${message.re ? ` re ${message.re}` : ""}]\n${message.text}`;
  if (message.kind === "info") return `[orchestrator info${message.id ? ` ${message.id}` : ""}]\n${message.text}`;
  return `[orchestrator order${message.id ? ` ${message.id}` : ""}]\n${message.text}`;
}

/** True for a submitted work order (`[orchestrator order …]`). */
export function isOrderText(text: string): boolean {
  return text.startsWith("[orchestrator order");
}

export const inboxDir = (sessionFile: string) => `${sessionFile}.inbox.d`;

/**
 * Parent side: publish one message. One file per message in the inbox dir;
 * the legacy append only while the child has not created the dir (it predates it).
 */
export function queueInboxMessage(sessionFile: string, message: InboxMessage): void {
  const dir = inboxDir(sessionFile);
  if (existsSync(dir)) enqueue(dir, message);
  else appendFileSync(`${sessionFile}.inbox`, JSON.stringify(message) + "\n");
}

/** Legacy `${inbox}.taken.<pid>.<ts>` files (oldest first), left by a child that predates the inbox dir. */
export function listTakenFiles(inbox: string): string[] {
  const prefix = `${basename(inbox)}.taken.`;
  let names: string[] = [];
  try {
    names = readdirSync(dirname(inbox)).filter((name) => name.startsWith(prefix));
  } catch {
    return [];
  }
  const ts = (name: string) => Number(name.split(".").pop()) || 0;
  return names.sort((a, b) => ts(a) - ts(b)).map((name) => join(dirname(inbox), name));
}

let lastLegacyTs = 0;
/** Move a legacy file into the dir as `legacy-<ts>-<uuid>.jsonl`; `ts` orders batches and starts the grace period. */
function moveLegacy(sessionFile: string, file: string, ts = (lastLegacyTs = Math.max(Date.now(), lastLegacyTs + 1))): void {
  try {
    renameSync(file, join(inboxDir(sessionFile), `legacy-${String(ts).padStart(13, "0")}-${randomUUID()}.jsonl`));
  } catch {} // Gone already, or retried on the next tick.
}

/** Legacy batches in the inbox dir, oldest first. */
function legacyBatches(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => name.startsWith("legacy-") && name.endsWith(".jsonl")).sort().map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/**
 * Child start: create the inbox dir (from now on the parent publishes there)
 * and queue the taken files a pre-dir child left behind, in their old order.
 */
export function openInbox(sessionFile: string): void {
  mkdirSync(inboxDir(sessionFile), { recursive: true, mode: 0o700 });
  for (const file of listTakenFiles(`${sessionFile}.inbox`)) moveLegacy(sessionFile, file, Number(file.split(".").pop()) || 0);
  importLegacyInbox(sessionFile);
}

/**
 * Move the legacy `${session}.inbox` file into the dir, and split batches older
 * than LEGACY_GRACE_MS into one message file each. Imported names start with
 * `0-` so they sort before every dir message: they were written before it existed.
 * The names derive from the batch, so a crash mid-import just rewrites them.
 */
export function importLegacyInbox(sessionFile: string, now = Date.now()): void {
  const dir = inboxDir(sessionFile);
  if (existsSync(`${sessionFile}.inbox`)) moveLegacy(sessionFile, `${sessionFile}.inbox`);
  for (const batch of legacyBatches(dir)) {
    const stem = basename(batch).slice("legacy-".length, -".jsonl".length);
    if (now - Number(stem.split("-")[0]) < LEGACY_GRACE_MS) continue;
    try {
      readFileSync(batch, "utf8").split("\n").filter((line) => line.trim()).forEach((line, i) => {
        const file = join(dir, `0-${stem}-${String(i).padStart(6, "0")}.json`);
        writeFileSync(`${file}.tmp`, line, { mode: 0o600 });
        renameSync(`${file}.tmp`, file);
      });
      unlinkSync(batch);
    } catch {} // The batch stays; retried on the next tick.
  }
}

/** Queued message files with their messages, in queue order; none while a legacy batch waits to go in front. */
function readQueue(sessionFile: string): Array<{ file: string; messages: InboxMessage[] }> {
  const queue: Array<{ file: string; messages: InboxMessage[] }> = [];
  const dir = inboxDir(sessionFile);
  let files: string[] = [];
  try {
    if (!legacyBatches(dir).length) files = queuedFiles(dir);
  } catch {}
  for (const file of files) {
    try {
      queue.push({ file, messages: parseInbox(readFileSync(file, "utf8")) });
    } catch {}
  }
  return queue;
}

/**
 * Hand every queued message to `send`, oldest first. A file is deleted only
 * after `send` returned; on a throw every file stays, so the batch is retried
 * on the next tick in the same order. Messages `send` returns are not consumed
 * yet: their files stay in front of anything queued later (so queued orders
 * stay on disk and count as undelivered on close). Malformed files are dropped.
 * Returns the consumed messages.
 */
export function drainInbox(sessionFile: string, send: (messages: InboxMessage[]) => InboxMessage[] | void): InboxMessage[] {
  const queue = readQueue(sessionFile);
  if (!queue.length) return [];
  const messages = queue.flatMap((entry) => entry.messages);
  let keep: InboxMessage[] = [];
  try {
    const out = messages.length ? send(messages) : undefined;
    if (Array.isArray(out)) keep = out;
  } catch {
    return [];
  }
  for (const { file, messages: held } of queue) {
    if (held.some((message) => keep.includes(message))) continue;
    try {
      unlinkSync(file);
    } catch {}
  }
  return messages.filter((message) => !keep.includes(message));
}

/** Peek without taking: does the inbox hold anything the child can act on now? */
export function inboxHasWork(sessionFile: string, canStartOrder: boolean): boolean {
  return readQueue(sessionFile).some(({ messages }) => messages.some((message) => canStartOrder || message.kind !== "order"));
}

/** Is anything still queued for the child, in either format? */
export function inboxPending(sessionFile: string): boolean {
  return existsSync(`${sessionFile}.inbox`) || queuedFiles(inboxDir(sessionFile)).length > 0 || legacyBatches(inboxDir(sessionFile)).length > 0;
}

/** Every file still holding inbox messages, oldest first: legacy files, then the dir's batches and messages. */
export function inboxFiles(sessionFile: string): string[] {
  const inbox = `${sessionFile}.inbox`;
  const dir = inboxDir(sessionFile);
  return [...listTakenFiles(inbox), inbox, ...legacyBatches(dir), ...queuedFiles(dir)].filter((file) => existsSync(file));
}
