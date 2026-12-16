/**
 * Child side of the inbox. The parent publishes each order, answer, info or
 * cancel as its own file in `${session}.inbox.d/` (temp file, then rename);
 * the child claims the ones it acts on (`.taken`), hands them to its model
 * and deletes them. Nothing is ever appended to a file the reader moves.
 *
 * Upgrading: files of the old single-file inbox (`${session}.inbox` and its
 * `.taken.*` siblings) are never run. At child start they are moved into an
 * archive dir and listed to the child and the lead (openInbox) until that
 * note went out (`.announced` marker in the archive).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { humanIds } from "./display.ts";
import { enqueue, parseInbox, parseInboxLine, queuedFiles, type InboxMessage, type InboxNote } from "./reports.ts";

/** Prefix of every orchestrator message the child submits (`[orchestrator order wo-7]`, `[orchestrator answer]`, …). */
export const ORCHESTRATOR_MARKER = "[orchestrator";

/** The text the child's model sees for one inbox message. */
export function formatInboxMessage(message: InboxMessage): string {
  if (message.kind === "answer") return `[orchestrator answer${message.re ? ` re ${message.re}` : ""}]\n${message.text}`;
  if (message.kind === "info") return `[orchestrator info${message.id ? ` ${message.id}` : ""}]\n${message.text}`;
  return `[orchestrator order${message.id ? ` ${message.id}` : ""}]\n${message.text}`;
}

/** An info message's text without its `[orchestrator info …]` header: what the pane shows under its own heading. */
export const infoBody = (content: string) => content.replace(/^\[orchestrator info[^\]\n]*\]\n?/, "");

/**
 * A2-22: the pane shows an order's or answer's `[orchestrator …]` header as a plain heading
 * (`Order from the lead · order 7`, `Answer from the lead · question 2`). Display only: the model keeps the envelope.
 * A2-29: a header opening a numbered item (`1. [orchestrator order wo-2] Goal: two`, the maybe-delivered note) is replaced inline.
 * Info reads `Info from the lead` without its m-N id, as in the info box (A2-17).
 */
export const leadHeadings = (markdown: string) =>
  markdown.replace(/^(\d+\. )?\[orchestrator (order|answer|info)(?: re)?(?: ([\w-]+))?\]($| )/gm, (match, item: string | undefined, kind: string, id: string | undefined, end: string) => {
    if (!item && end) return match; // typed text that merely starts with a header
    const ref = id && kind !== "info" ? humanIds(id).trim() : "";
    const heading = `**${kind[0].toUpperCase()}${kind.slice(1)} from the lead${ref ? ` · ${ref}` : ""}**`;
    return item ? `${item}${heading}${end}` : `${heading}\n`;
  });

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
 * start one and no answer is queued before it. Other orders stay queued, untouched.
 * FIFO (CX-1): an order that starts goes before the answers queued after it; they
 * stay queued and steer into its run next tick, as they would have had they come
 * a tick later (a compaction holds both in one batch).
 * After an incomplete scan no order starts, and a cancel of neither a scanned
 * order nor `openOrder` waits: its order may be in the unread part.
 */
export function pickInbox(messages: InboxMessage[], canStartOrder: boolean, complete = true, openOrder?: string): InboxMessage[] {
  const orderIds = new Set(messages.filter((message) => message.kind === "order").map((message) => message.id));
  const deferred = complete ? [] : messages.filter((message) => message.kind === "cancel" && message.re !== openOrder && !orderIds.has(message.re));
  const cancelled = new Set(messages.filter((message) => message.kind === "cancel" && !deferred.includes(message)).map((message) => message.re));
  const waiting = messages.filter((message) => message.kind === "order" && !(message.id && cancelled.has(message.id)));
  const firstAnswer = messages.findIndex((message) => message.kind === "answer");
  const start = canStartOrder && complete && waiting.length && (firstAnswer < 0 || messages.indexOf(waiting[0]) < firstAnswer) ? waiting.slice(0, 1) : [];
  return messages.filter((message) => !deferred.includes(message) && !(start.length && message.kind === "answer") && (!waiting.includes(message) || start.includes(message)));
}

/**
 * Hand the queued messages `pick` selects to `send`, oldest first. `complete`
 * is false when a read error cut the scan short. Their files are claimed first
 * (renamed `.taken`), so a crash after the handoff never replays them: on
 * restart openInbox reports them as maybe delivered. Cancels are claimed last,
 * so a crash between claims never leaves a cancel taken and its order queued
 * to run. If one can't be claimed,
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
  const isCancel = (entry: { messages: InboxMessage[] }) => Number(entry.messages.some((message) => message.kind === "cancel"));
  const claims = queue.filter((entry) => entry.messages.some((message) => picked.includes(message))).sort((a, b) => isCancel(a) - isCancel(b));
  for (const entry of claims) {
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

/** Messages of old-format inbox files, read once per inode and listed once per id (or line). Throws on a read error. */
function oldMessages(files: string[]): InboxMessage[] {
  const inodes = new Set<string>();
  const seen = new Set<string>();
  const messages: InboxMessage[] = [];
  for (const file of files) {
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
  }
  return messages;
}

/** Files of an old-version inbox (`${session}.inbox`, `.inbox.taken.*`, `.requeue`) in `dir`. Throws on a read error. */
function oldInboxFiles(dir: string, inbox: string): string[] {
  return readdirSync(dir).filter((name) => name === inbox || name.startsWith(`${inbox}.taken.`)).sort().map((name) => join(dir, name));
}

const LEGACY = /^legacy-\d+$/;
/** Marker file in an archive whose pre-upgrade note went out. */
const ANNOUNCED = ".announced";

/**
 * Move the old-version inbox files into a new `${session}.inbox.d/legacy-<ts>/`
 * without running them. Returns that archive and the files a failed move left in place.
 */
function archiveOldInbox(sessionFile: string): { archive?: string; unmoved: string[] } {
  let files: string[] = [];
  try {
    files = oldInboxFiles(dirname(sessionFile), `${basename(sessionFile)}.inbox`);
  } catch {}
  if (!files.length) return { unmoved: [] };
  const archive = join(inboxDir(sessionFile), `legacy-${Date.now()}`);
  mkdirSync(archive, { recursive: true, mode: 0o700 });
  const unmoved = files.filter((file) => {
    try {
      renameSync(file, join(archive, basename(file)));
      return false;
    } catch {
      return true; // Left in place: archived at the next start.
    }
  });
  return { archive, unmoved };
}

/** The pre-upgrade note for the archived `files` and the `unmoved` ones, each named where it is; throws on a read error. */
function oldNote(archive: string, files: string[], unmoved: string[]): InboxNote | undefined {
  const messages = oldMessages([...files, ...unmoved]);
  if (!messages.length) return undefined;
  const firstLines = messages.map((message) => JSON.stringify((message.text.split("\n").find((line) => line.trim()) ?? "").trim().slice(0, 60)));
  const where = [...(files.length ? [`Archived in ${archive}.`] : []), ...(unmoved.length ? [`Not moved (still at ${unmoved.join(", ")}).`] : [])];
  return {
    v: 2,
    state: "pre-upgrade",
    ids: ids(messages),
    report: `Found ${messages.length} message(s) from before the pi-flock upgrade (ids ${ids(messages).join(", ") || "none"}; first lines ${firstLines.join(", ")}). They were not run; resend any that still matter. ${where.join(" ")}`,
  };
}

/**
 * Archive the old-version inbox files (archiveOldInbox), then note each
 * archive not announced yet. An archive that can't be read, or whose note
 * failed, is not marked and is tried again at the next start.
 */
function announceOldInbox(sessionFile: string, surface: (note: InboxNote) => void): void {
  const dir = inboxDir(sessionFile);
  const { archive: created, unmoved } = archiveOldInbox(sessionFile);
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((name) => LEGACY.test(name)).sort();
  } catch {}
  for (const archive of names.map((name) => join(dir, name))) {
    if (existsSync(join(archive, ANNOUNCED))) continue;
    try {
      const note = oldNote(archive, oldInboxFiles(archive, `${basename(sessionFile)}.inbox`), archive === created ? unmoved : []);
      if (note) surface(note);
      writeFileSync(join(archive, ANNOUNCED), "");
    } catch {} // Not read or not announced: tried again at the next start.
  }
}

/**
 * Child start: create the inbox dir and hand `surface` one note per kind of
 * message that will not run: old-version inbox files (archived, see
 * announceOldInbox), and messages a previous run took but never deleted (they
 * may have reached the model already; deleted once `surface` returned).
 */
export function openInbox(sessionFile: string, surface: (note: InboxNote) => void = () => {}): void {
  const dir = inboxDir(sessionFile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  announceOldInbox(sessionFile, surface);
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
export function inboxHasWork(sessionFile: string, canStartOrder: boolean, openOrder?: string): boolean {
  const { queue, complete } = readQueue(sessionFile);
  return pickInbox(queue.flatMap((entry) => entry.messages), canStartOrder, complete, openOrder).length > 0;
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
 * one `errors` entry per file or archive that could not be read (an unread
 * archive is not in `archives`, so it stays unlisted for the next close).
 * `skip`: files and archives an earlier close already listed (A2-6).
 */
export function scanInbox(sessionFile: string, skip: ReadonlySet<string> = new Set()): {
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
    if (skip.has(file)) continue;
    if (LEGACY.test(name)) {
      try {
        out.archives.push({ dir: file, messages: oldMessages(oldInboxFiles(file, `${basename(sessionFile)}.inbox`)) });
      } catch (error: any) {
        out.errors.push(`${file}: ${error?.code ?? error?.message ?? error}`);
      }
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
