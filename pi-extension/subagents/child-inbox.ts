/**
 * Child side of the inbox. The parent publishes each order, answer, info or
 * cancel as its own file in `${session}.inbox.d/` (temp file, then rename);
 * the child takes them in name order, hands them to its model and deletes
 * them. Nothing is ever appended to a file the reader moves.
 *
 * Legacy: a child started before the inbox dir existed reads only the single
 * appended `${session}.inbox` file. The parent keeps appending to that file
 * until the child creates `.inbox.d/` (the marker, see openInbox). This child
 * never moves or truncates it: it reads complete lines in place past a byte
 * cursor and copies them into the dir.
 */
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, unlinkSync, appendFileSync } from "node:fs";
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
const legacyCursorFile = (sessionFile: string) => join(inboxDir(sessionFile), "legacy.cursor");
const errorText = (error: any) => String(error?.code ?? error?.message ?? error);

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

/** Which legacy file (inode + birth time: a lead's close replaces it) and how far it was copied. */
type LegacyCursor = { ino: number; birth: number; offset: number };

/**
 * Complete lines of the legacy file past the cursor, each with its byte offset.
 * A trailing line without `\n` is still being written: not read until it ends,
 * except by `close` (no writer left). Undefined when there is no legacy file.
 */
function readLegacy(sessionFile: string, close = false): { lines: Array<{ offset: number; text: string }>; cursor: LegacyCursor } | undefined {
  let fd: number;
  try {
    fd = openSync(`${sessionFile}.inbox`, "r");
  } catch (error: any) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    let saved: LegacyCursor | undefined;
    try {
      saved = JSON.parse(readFileSync(legacyCursorFile(sessionFile), "utf8"));
    } catch {}
    const start = saved && saved.ino === stat.ino && saved.birth === stat.birthtimeMs && saved.offset <= stat.size ? saved.offset : 0;
    const buffer = Buffer.alloc(stat.size - start);
    const read = buffer.length ? readSync(fd, buffer, 0, buffer.length, start) : 0;
    const end = close ? read : buffer.subarray(0, read).lastIndexOf(0x0a) + 1;
    const lines: Array<{ offset: number; text: string }> = [];
    for (let pos = 0; pos < end;) {
      const newline = buffer.indexOf(0x0a, pos);
      const stop = newline === -1 || newline >= end ? end : newline;
      const text = buffer.toString("utf8", pos, stop);
      if (text.trim()) lines.push({ offset: start + pos, text });
      pos = stop + 1;
    }
    return { lines, cursor: { ino: stat.ino, birth: stat.birthtimeMs, offset: start + end } };
  } finally {
    closeSync(fd);
  }
}

/**
 * Copy new complete lines of the legacy file into the dir, one message file
 * each. The file itself is never moved or truncated: an old lead may still
 * hold it open. Copies are staged as `.import` (not queued), the cursor is
 * saved, and only then are they queued: a line is never queued without a
 * durable cursor past it, and a crash before the cursor rewrites the same
 * staged names (they derive from the file and offset). `0-` sorts them before
 * every dir message (they were written before the dir existed).
 */
function importLegacyInbox(sessionFile: string): void {
  const dir = inboxDir(sessionFile);
  try {
    const legacy = readLegacy(sessionFile);
    if (!legacy) return;
    const { ino, birth } = legacy.cursor;
    for (const { offset, text } of legacy.lines) {
      writeAtomic(join(dir, `0-${String(Math.floor(birth)).padStart(13, "0")}-${ino}-${String(offset).padStart(15, "0")}.json${IMPORT}`), text);
    }
    const staged = readdirSync(dir).filter((name) => name.endsWith(`.json${IMPORT}`));
    if (!staged.length) return;
    writeAtomic(legacyCursorFile(sessionFile), JSON.stringify(legacy.cursor));
    for (const name of staged) renameSync(join(dir, name), join(dir, name.slice(0, -IMPORT.length)));
  } catch {} // Unreadable or no space: retried next tick; dir messages flow meanwhile.
}

const IMPORT = ".import";
const TAKEN = ".taken";
const REJECTED = ".rejected";
/** Taken files of this process whose last step failed: `unlink` after a handoff, `requeue` when not handed off. */
const retries = new Map<string, "unlink" | "requeue">();

function retryPending(dir: string): void {
  for (const [file, action] of retries) {
    if (!file.startsWith(`${dir}/`)) continue;
    try {
      if (action === "unlink") unlinkSync(file);
      else renameSync(file, file.slice(0, -TAKEN.length));
      retries.delete(file);
    } catch (error: any) {
      if (error?.code === "ENOENT") retries.delete(file);
    }
  }
}

/** Queued message files with their messages, in queue order. Bad files are renamed `.rejected` and skipped. */
function readQueue(sessionFile: string): Array<{ file: string; messages: InboxMessage[] }> {
  const queue: Array<{ file: string; messages: InboxMessage[] }> = [];
  let files: string[] = [];
  try {
    files = queuedFiles(inboxDir(sessionFile));
  } catch {}
  for (const file of files) {
    let messages: InboxMessage[] = [];
    try {
      messages = parseInbox(readFileSync(file, "utf8"));
    } catch {}
    if (messages.length) queue.push({ file, messages });
    else {
      try {
        renameSync(file, `${file}${REJECTED}`);
      } catch {} // Still skipped: it holds no message for the child.
    }
  }
  return queue;
}

/** Each tick: finish the deletes and rename-backs that failed earlier, and copy new legacy lines. */
export function syncInbox(sessionFile: string): void {
  retryPending(inboxDir(sessionFile));
  importLegacyInbox(sessionFile);
}

/**
 * Hand every queued message to `send`, oldest first. Each file is first taken
 * (renamed `.taken`), so a crash after the handoff can never replay it: on
 * restart openInbox reports it as maybe delivered. After `send` returns, the
 * taken files are deleted; messages `send` returns (queued orders) and a batch
 * whose `send` threw go back to their place. A failed delete or rename back is
 * retried on later calls, never re-sent. Returns the consumed messages.
 */
export function drainInbox(sessionFile: string, send: (messages: InboxMessage[]) => InboxMessage[] | void): InboxMessage[] {
  const dir = inboxDir(sessionFile);
  retryPending(dir);
  const queue: Array<{ file: string; messages: InboxMessage[] }> = [];
  for (const entry of readQueue(sessionFile)) {
    try {
      renameSync(entry.file, `${entry.file}${TAKEN}`);
      queue.push({ file: `${entry.file}${TAKEN}`, messages: entry.messages });
    } catch {} // Not taken, not sent: tried again next call.
  }
  if (!queue.length) return [];
  const messages = queue.flatMap((entry) => entry.messages);
  let keep: InboxMessage[] = messages;
  try {
    const out = send(messages);
    keep = Array.isArray(out) ? out : [];
  } catch {}
  const settle = (file: string, action: "unlink" | "requeue") => {
    try {
      if (action === "unlink") unlinkSync(file);
      else renameSync(file, file.slice(0, -TAKEN.length));
    } catch {
      retries.set(file, action);
    }
  };
  for (const { file, messages: held } of queue) settle(file, held.some((message) => keep.includes(message)) ? "requeue" : "unlink");
  return messages.filter((message) => !keep.includes(message));
}

/**
 * Child start: create the inbox dir (from now on the parent publishes there),
 * copy the legacy file's new lines, and hand `surface` the messages a previous
 * run took but never deleted (dir `.taken` files, legacy `${inbox}.taken.*`):
 * they may have reached the model already, so they are reported, not re-run.
 * Their files are deleted once `surface` returned.
 */
export function openInbox(sessionFile: string, surface: (messages: InboxMessage[]) => void = () => {}): void {
  const dir = inboxDir(sessionFile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  importLegacyInbox(sessionFile);
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(`.json${TAKEN}`)).sort();
  } catch {}
  const files = [...listTakenFiles(`${sessionFile}.inbox`), ...names.map((name) => join(dir, name))];
  const messages: InboxMessage[] = [];
  const read: string[] = [];
  for (const file of files) {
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
  return readQueue(sessionFile).some(({ messages }) => messages.some((message) => canStartOrder || message.kind !== "order"));
}

/** Is anything still queued for the child, in either format? */
export function inboxPending(sessionFile: string): boolean {
  try {
    return queuedFiles(inboxDir(sessionFile)).length > 0 || !!readLegacy(sessionFile)?.lines.length;
  } catch {
    return true;
  }
}

/**
 * Parent close scan of a closed child's inbox. Every file is read on its own:
 * `undelivered` lines (queued, rejected, legacy lines past the cursor),
 * `maybeDelivered` lines (taken but not deleted), `files` to remove after
 * keeping the lines, and one `errors` entry per file that could not be read.
 */
export function scanInbox(sessionFile: string): { undelivered: string[]; maybeDelivered: string[]; files: string[]; errors: string[] } {
  const out = { undelivered: [] as string[], maybeDelivered: [] as string[], files: [] as string[], errors: [] as string[] };
  const add = (file: string, into: string[]) => {
    try {
      into.push(...readFileSync(file, "utf8").split("\n").filter((line) => line.trim()));
      out.files.push(file);
    } catch (error) {
      out.errors.push(`${file}: ${errorText(error)}`);
    }
  };
  const inbox = `${sessionFile}.inbox`;
  for (const file of listTakenFiles(inbox)) add(file, out.maybeDelivered);
  try {
    const legacy = readLegacy(sessionFile, true);
    if (legacy) {
      out.undelivered.push(...legacy.lines.map((line) => line.text));
      out.files.push(inbox, legacyCursorFile(sessionFile));
    }
  } catch (error) {
    out.errors.push(`${inbox}: ${errorText(error)}`);
  }
  const dir = inboxDir(sessionFile);
  let names: string[] = [];
  try {
    names = readdirSync(dir).sort();
  } catch (error: any) {
    if (error?.code !== "ENOENT") out.errors.push(`${dir}: ${errorText(error)}`);
  }
  for (const name of names) {
    if (name.endsWith(".json") || name.endsWith(`.json${REJECTED}`)) add(join(dir, name), out.undelivered);
    else if (name.endsWith(`.json${TAKEN}`)) add(join(dir, name), out.maybeDelivered);
    // Staged legacy copies: the legacy file is authoritative, so they are only removed.
    else if (name.endsWith(`.json${IMPORT}`)) out.files.push(join(dir, name));
  }
  return out;
}
