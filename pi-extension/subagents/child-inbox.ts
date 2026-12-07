/**
 * Child side of the inbox. The parent publishes each order, answer, info or
 * cancel as its own file in `${session}.inbox.d/` (temp file, then rename);
 * the child claims the ones it acts on (`.taken`), hands them to its model
 * and deletes them. Nothing is ever appended to a file the reader moves.
 *
 * Upgrading: files of the old single-file inbox (`${session}.inbox` and its
 * `.taken.*` siblings) are never run. At child start they are moved into an
 * archive dir and listed once to the child and the lead (openInbox).
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { enqueue, parseInbox, parseInboxLine, queuedFiles, type InboxMessage, type InboxNote } from "./reports.ts";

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

/** A message that failed to go back to its place: claiming newer ones now would let them overtake it. */
function requeuePending(sessionFile: string): boolean {
  return [...retries].some(([file, action]) => action === "requeue" && file.startsWith(`${inboxDir(sessionFile)}/`));
}

/**
 * Queued message files with their messages, in queue order. Content that was
 * read and holds no valid message is renamed `.rejected`. A file that can't be
 * read right now (EIO, EMFILE, …) ends the list (`complete: false`): it is
 * retried next tick, and nothing queued after it may overtake it.
 */
function readQueue(sessionFile: string): { queue: Array<{ file: string; messages: InboxMessage[] }>; complete: boolean } {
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
      return { queue, complete: false };
    }
    const messages = parseInbox(raw);
    if (messages.length) queue.push({ file, messages });
    else {
      try {
        renameSync(file, `${file}${REJECTED}`);
      } catch {} // Still skipped: it holds no message for the child.
    }
  }
  return { queue, complete: true };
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
 * Hand the queued messages `pick` selects to `send`, oldest first. `complete`
 * is false when a read error cut the scan short. Their files are claimed first
 * (renamed `.taken`), so a crash after the handoff never replays them: on
 * restart openInbox reports them as maybe delivered. If one can't be claimed,
 * the whole batch waits for the next call, and nothing new is claimed while a
 * message waits to go back to its place (no overtaking). After `send` the taken
 * files are deleted; messages `send` returns and a batch whose `send` threw go
 * back to their place. A failed delete or rename back is retried on later
 * calls, never re-sent. Returns the consumed messages.
 */
export function drainInbox(
  sessionFile: string,
  send: (messages: InboxMessage[]) => InboxMessage[] | void,
  pick: (messages: InboxMessage[], complete: boolean) => InboxMessage[] = (messages) => messages,
): InboxMessage[] {
  retryInbox(sessionFile);
  if (requeuePending(sessionFile)) return [];
  const { queue, complete } = readQueue(sessionFile);
  const picked = pick(queue.flatMap((entry) => entry.messages), complete);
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

const ids = (messages: InboxMessage[]) => messages.map((message) => message.id).filter((id): id is string => !!id);

/** Messages of old-format inbox files, read once per inode and listed once per id (or line). */
function oldMessages(files: string[]): InboxMessage[] {
  const inodes = new Set<string>();
  const seen = new Set<string>();
  const messages: InboxMessage[] = [];
  for (const file of files) {
    try {
      const { dev, ino } = statSync(file);
      if (inodes.has(`${dev}:${ino}`)) continue;
      inodes.add(`${dev}:${ino}`);
      for (const line of readFileSync(file, "utf8").split("\n")) {
        const message = parseInboxLine(line);
        const key = message?.id ?? line.trim();
        if (!message || seen.has(key)) continue;
        seen.add(key);
        messages.push(message);
      }
    } catch {} // Unreadable: archived anyway; the files are the record.
  }
  return messages;
}

/** Files of an old-version inbox (`${session}.inbox`, `.inbox.taken.*`, `.requeue`) in `dir`. */
function oldInboxFiles(dir: string, inbox: string): string[] {
  try {
    return readdirSync(dir).filter((name) => name === inbox || name.startsWith(`${inbox}.taken.`)).sort().map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/**
 * Move the old-version inbox files into `${session}.inbox.d/legacy-<ts>/`
 * without running them; their messages, deduplicated, for the note.
 */
function archiveOldInbox(sessionFile: string): InboxNote | undefined {
  const files = oldInboxFiles(dirname(sessionFile), `${basename(sessionFile)}.inbox`);
  if (!files.length) return undefined;
  const messages = oldMessages(files);
  const archive = join(inboxDir(sessionFile), `legacy-${Date.now()}`);
  mkdirSync(archive, { recursive: true, mode: 0o700 });
  for (const file of files) {
    try {
      renameSync(file, join(archive, basename(file)));
    } catch {} // Left in place: listed again at the next start.
  }
  if (!messages.length) return undefined;
  const firstLines = messages.map((message) => JSON.stringify((message.text.split("\n").find((line) => line.trim()) ?? "").trim().slice(0, 60)));
  return {
    v: 2,
    state: "pre-upgrade",
    ids: ids(messages),
    report: `Found ${messages.length} message(s) from before the pi-flock upgrade (ids ${ids(messages).join(", ") || "none"}; first lines ${firstLines.join(", ")}). They were not run; resend any that still matter. Archived in ${archive}.`,
  };
}

/**
 * Child start: create the inbox dir and hand `surface` one note per kind of
 * message that will not run: old-version inbox files (archived, see
 * archiveOldInbox), and messages a previous run took but never deleted (they
 * may have reached the model already; deleted once `surface` returned).
 */
export function openInbox(sessionFile: string, surface: (note: InboxNote) => void = () => {}): void {
  const dir = inboxDir(sessionFile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const old = archiveOldInbox(sessionFile);
  if (old) surface(old);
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
  if (messages.length) {
    const list = messages.map((message, i) => `${i + 1}. ${formatInboxMessage(message).replace("]\n", "] ")}`).join("\n\n");
    surface({
      v: 2,
      state: "maybe-delivered",
      ids: ids(messages),
      report: `${messages.length} message(s) were taken before a restart and may have been delivered already; they were not re-run. Check the session's history and reports; resend any that did not run:\n\n${list}`,
    });
  }
  for (const file of read) {
    try {
      unlinkSync(file);
    } catch {}
  }
}

/** Peek without taking: does the inbox hold anything the child can act on now? */
export function inboxHasWork(sessionFile: string, canStartOrder: boolean): boolean {
  const { queue, complete } = readQueue(sessionFile);
  return pickInbox(queue.flatMap((entry) => entry.messages), canStartOrder && complete).length > 0;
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
 * not deleted), `files` to remove after keeping the lines, `archives`
 * (old-version messages, not run; see archiveOldInbox) not listed before, and
 * one `errors` entry per file that could not be read.
 */
export function scanInbox(sessionFile: string): {
  undelivered: string[];
  maybeDelivered: string[];
  files: string[];
  archives: Array<{ dir: string; messages: InboxMessage[] }>;
  errors: string[];
} {
  const out = { undelivered: [] as string[], maybeDelivered: [] as string[], files: [] as string[], archives: [] as Array<{ dir: string; messages: InboxMessage[] }>, errors: [] as string[] };
  const dir = inboxDir(sessionFile);
  let names: string[] = [];
  try {
    names = readdirSync(dir).sort();
  } catch (error: any) {
    if (error?.code !== "ENOENT") out.errors.push(`${dir}: ${error?.code ?? error}`);
  }
  for (const name of names) {
    const file = join(dir, name);
    if (/^legacy-\d+$/.test(name)) {
      out.archives.push({ dir: file, messages: oldMessages(oldInboxFiles(file, `${basename(sessionFile)}.inbox`)) });
      continue;
    }
    const into = name.endsWith(".json") || name.endsWith(`.json${REJECTED}`) ? out.undelivered : name.endsWith(`.json${TAKEN}`) ? out.maybeDelivered : undefined;
    if (!into) continue;
    try {
      into.push(...readFileSync(file, "utf8").split("\n").filter((line) => line.trim()));
      out.files.push(file);
    } catch (error: any) {
      out.errors.push(`${file}: ${error?.code ?? error?.message ?? error}`);
    }
  }
  return out;
}
