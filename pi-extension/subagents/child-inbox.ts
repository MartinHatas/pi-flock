/**
 * Child side of the inbox. The parent publishes each order, answer, info or
 * cancel as its own file in `${session}.inbox.d/` (temp file, then rename);
 * the child claims the ones it acts on (`.taken`), hands them to its model
 * and deletes them. Nothing is ever appended to a file the reader moves.
 *
 * Upgrading: the single appended `${session}.inbox` file of older versions is
 * drained once at child start (openInbox). The lead must be reloaded first,
 * so no old writer is left.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { enqueue, parseInbox, queuedFiles, writeAtomic, type InboxMessage } from "./reports.ts";

/** Prefix of every orchestrator message the child submits (`[orchestrator order wo-7]`, `[orchestrator answer]`, …). */
export const ORCHESTRATOR_MARKER = "[orchestrator";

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

/** Parent side: publish one message as its own file. */
export function queueInboxMessage(sessionFile: string, message: InboxMessage): void {
  enqueue(inboxDir(sessionFile), message);
}

const TAKEN = ".taken";
const REJECTED = ".rejected";
/** Taken files of this process whose last step failed: `unlink` after a handoff, `requeue` when not handed off. */
const retries = new Map<string, "unlink" | "requeue">();

function settle(file: string, action: "unlink" | "requeue"): void {
  try {
    if (action === "unlink") unlinkSync(file);
    else renameSync(file, file.slice(0, -TAKEN.length));
    retries.delete(file);
  } catch (error: any) {
    if (error?.code === "ENOENT") retries.delete(file);
    else retries.set(file, action);
  }
}

/** Each tick: finish the deletes and rename-backs that failed earlier; never re-sends. */
export function retryInbox(sessionFile: string): void {
  for (const [file, action] of retries) if (file.startsWith(`${inboxDir(sessionFile)}/`)) settle(file, action);
}

/**
 * Queued message files with their messages, in queue order. Content that was
 * read and holds no valid message is renamed `.rejected`. A file that can't be
 * read right now (EIO, EMFILE, …) ends the list: it is retried next tick, and
 * nothing queued after it may overtake it.
 */
function readQueue(sessionFile: string): Array<{ file: string; messages: InboxMessage[] }> {
  const queue: Array<{ file: string; messages: InboxMessage[] }> = [];
  let files: string[] = [];
  try {
    files = queuedFiles(inboxDir(sessionFile));
  } catch {}
  for (const file of files) {
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch (error: any) {
      // Gone, or a directory: not a message. The close scan names the directory.
      if (error?.code === "ENOENT" || error?.code === "EISDIR") continue;
      break;
    }
    const messages = parseInbox(raw);
    if (messages.length) queue.push({ file, messages });
    else {
      try {
        renameSync(file, `${file}${REJECTED}`);
      } catch {} // Still skipped: it holds no message for the child.
    }
  }
  return queue;
}

/**
 * The messages a child acts on this tick: every answer, info and cancel, the
 * queued orders those cancels drop, and the first other order when it may
 * start one and no answer is pending. Other orders stay queued, untouched.
 */
export function pickInbox(messages: InboxMessage[], canStartOrder: boolean): InboxMessage[] {
  const cancelled = new Set(messages.filter((message) => message.kind === "cancel").map((message) => message.re));
  const waiting = messages.filter((message) => message.kind === "order" && !(message.id && cancelled.has(message.id)));
  const start = canStartOrder && !messages.some((message) => message.kind === "answer") ? waiting.slice(0, 1) : [];
  return messages.filter((message) => !waiting.includes(message) || start.includes(message));
}

/**
 * Hand the queued messages `pick` selects to `send`, oldest first. Their files
 * are claimed first (renamed `.taken`), so a crash after the handoff never
 * replays them: on restart openInbox reports them as maybe delivered. If one
 * can't be claimed, the whole batch waits for the next call (no overtaking).
 * After `send` the taken files are deleted; messages `send` returns and a batch
 * whose `send` threw go back to their place. A failed delete or rename back is
 * retried on later calls, never re-sent. Returns the consumed messages.
 */
export function drainInbox(
  sessionFile: string,
  send: (messages: InboxMessage[]) => InboxMessage[] | void,
  pick: (messages: InboxMessage[]) => InboxMessage[] = (messages) => messages,
): InboxMessage[] {
  retryInbox(sessionFile);
  const queue = readQueue(sessionFile);
  const picked = pick(queue.flatMap((entry) => entry.messages));
  const taken: Array<{ file: string; messages: InboxMessage[] }> = [];
  for (const entry of queue.filter((entry) => entry.messages.some((message) => picked.includes(message)))) {
    try {
      renameSync(entry.file, `${entry.file}${TAKEN}`);
      taken.push({ file: `${entry.file}${TAKEN}`, messages: entry.messages });
    } catch {
      for (const claimed of taken) settle(claimed.file, "requeue");
      return [];
    }
  }
  if (!taken.length) return [];
  let keep: InboxMessage[] = picked;
  try {
    const out = send(picked);
    keep = Array.isArray(out) ? out : [];
  } catch {}
  for (const { file, messages } of taken) settle(file, messages.some((message) => keep.includes(message)) ? "requeue" : "unlink");
  return picked.filter((message) => !keep.includes(message));
}

/** Old-format files of `${session}.inbox`, oldest first, each with the name prefix its queued copies get. */
function oldInboxFiles(sessionFile: string): Array<{ file: string; key: string }> {
  const inbox = `${sessionFile}.inbox`;
  let names: string[] = [];
  try {
    names = readdirSync(dirname(inbox));
  } catch {}
  const taken = names.flatMap((name) => {
    const match = name.startsWith(`${basename(inbox)}.taken.`) && /\.taken\.(\d+)\.(\d+)(\.requeue)?$/.exec(name);
    return match ? [{ file: join(dirname(inbox), name), key: `${match[2].padStart(13, "0")}-${match[1]}${match[3] ? "-r" : ""}` }] : [];
  });
  return [...taken.sort((a, b) => a.key.localeCompare(b.key)), ...(existsSync(inbox) ? [{ file: inbox, key: "9999999999999-inbox" }] : [])];
}

/**
 * Queue each line of the old single inbox file (and its `.taken.*` files) as
 * its own message, in front of every newer message (`0-` sorts first), then
 * delete the old file. Copy names derive from the file, so a crash before the
 * delete rewrites the same copies; a failed delete removes them again.
 */
function drainOldInbox(sessionFile: string): void {
  const dir = inboxDir(sessionFile);
  for (const { file, key } of oldInboxFiles(sessionFile)) {
    const copies: string[] = [];
    try {
      readFileSync(file, "utf8").split("\n").filter((line) => line.trim()).forEach((line, i) => {
        const copy = join(dir, `0-${key}-${String(i).padStart(6, "0")}.json`);
        writeAtomic(copy, line);
        copies.push(copy);
      });
      unlinkSync(file);
    } catch {
      // Left for the next start, without copies that would run twice.
      for (const copy of copies) {
        try {
          unlinkSync(copy);
        } catch {}
      }
    }
  }
}

/**
 * Child start: create the inbox dir, drain an old-format inbox once, and hand
 * `surface` the messages a previous run took but never deleted: they may have
 * reached the model already, so they are reported, not re-run. Their files are
 * deleted once `surface` returned.
 */
export function openInbox(sessionFile: string, surface: (messages: InboxMessage[]) => void = () => {}): void {
  const dir = inboxDir(sessionFile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  drainOldInbox(sessionFile);
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(`.json${TAKEN}`)).sort();
  } catch {}
  const messages: InboxMessage[] = [];
  const read: string[] = [];
  for (const file of names.map((name) => join(dir, name))) {
    try {
      messages.push(...parseInbox(readFileSync(file, "utf8")));
      read.push(file);
    } catch {} // Unreadable: left for the parent's close scan, which names the error.
  }
  if (!read.length) return;
  if (messages.length) surface(messages);
  for (const file of read) {
    try {
      unlinkSync(file);
    } catch {}
  }
}

/** Peek without taking: does the inbox hold anything the child can act on now? */
export function inboxHasWork(sessionFile: string, canStartOrder: boolean): boolean {
  return pickInbox(readQueue(sessionFile).flatMap((entry) => entry.messages), canStartOrder).length > 0;
}

/** Is anything still queued for the child? */
export function inboxPending(sessionFile: string): boolean {
  try {
    return queuedFiles(inboxDir(sessionFile)).length > 0;
  } catch {
    return true;
  }
}

/**
 * Parent close scan of a closed child's inbox. Every file is read on its own:
 * `undelivered` lines (queued or rejected), `maybeDelivered` lines (taken but
 * not deleted), `files` to remove after keeping the lines, and one `errors`
 * entry per file that could not be read.
 */
export function scanInbox(sessionFile: string): { undelivered: string[]; maybeDelivered: string[]; files: string[]; errors: string[] } {
  const out = { undelivered: [] as string[], maybeDelivered: [] as string[], files: [] as string[], errors: [] as string[] };
  const dir = inboxDir(sessionFile);
  let names: string[] = [];
  try {
    names = readdirSync(dir).sort();
  } catch (error: any) {
    if (error?.code !== "ENOENT") out.errors.push(`${dir}: ${error?.code ?? error}`);
  }
  for (const name of names) {
    const into = name.endsWith(".json") || name.endsWith(`.json${REJECTED}`) ? out.undelivered : name.endsWith(`.json${TAKEN}`) ? out.maybeDelivered : undefined;
    if (!into) continue;
    const file = join(dir, name);
    try {
      into.push(...readFileSync(file, "utf8").split("\n").filter((line) => line.trim()));
      out.files.push(file);
    } catch (error: any) {
      out.errors.push(`${file}: ${error?.code ?? error?.message ?? error}`);
    }
  }
  return out;
}
